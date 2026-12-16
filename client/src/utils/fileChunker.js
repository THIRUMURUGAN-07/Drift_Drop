import { Sha256Hasher, decryptChunk, encryptChunk } from './crypto.js';

// 240 KB plaintext per packet keeps framed size (240 KB + 32 B header/tag) safely under WebRTC 256 KB SCTP maxMessageSize
export const CHUNK_SIZE = 240 * 1024;
export const BUFFER_LOW_WATER_MARK = 4 * 1024 * 1024; // 4 MB resume threshold
export const BUFFER_HIGH_WATER_MARK = 16 * 1024 * 1024; // 16 MB max buffer cap

export const sanitizeFileName = (rawName) => {
  const cleaned = String(rawName || 'received_file')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/\\]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim();
  return (cleaned || 'received_file').slice(0, 255);
};

export const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** idx;
  return `${value.toFixed(idx === 0 ? 0 : 2)} ${units[idx]}`;
};

export const formatDuration = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.floor(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${String(remMins).padStart(2, '0')}m`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
};

export const getEffectiveChunkSize = (peerConnection) => {
  const maxMsg = peerConnection?.sctp?.maxMessageSize;
  if (Number.isFinite(maxMsg) && maxMsg > 4096) {
    return Math.min(CHUNK_SIZE, maxMsg - 1024);
  }
  return CHUNK_SIZE;
};

/**
 * Waits for an RTCDataChannel to enter 'open' state up to timeoutMs before streaming.
 */
export const waitForChannelOpen = (dataChannel, timeoutMs = 20000) => {
  if (!dataChannel) {
    return Promise.reject(new Error('DataChannel instance is missing'));
  }
  if (dataChannel.readyState === 'open') {
    return Promise.resolve();
  }
  if (dataChannel.readyState === 'closing' || dataChannel.readyState === 'closed') {
    return Promise.reject(new Error('DataChannel closed before opening'));
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for peer tunnel to open (20s)'));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      dataChannel.removeEventListener('open', onOpen);
      dataChannel.removeEventListener('close', onClose);
      dataChannel.removeEventListener('error', onError);
    };

    const onOpen = () => {
      cleanup();
      resolve();
    };

    const onClose = () => {
      cleanup();
      reject(new Error('Peer DataChannel closed before opening'));
    };

    const onError = () => {
      cleanup();
      reject(new Error('Peer DataChannel error before opening'));
    };

    dataChannel.addEventListener('open', onOpen);
    dataChannel.addEventListener('close', onClose);
    dataChannel.addEventListener('error', onError);
  });
};

/**
 * Event-driven backpressure guard: pauses reading when bufferedAmount > 16 MB
 * and resumes when bufferedamountlow fires at <= 4 MB.
 */
const waitForBufferDrain = (dataChannel, signal) => {
  if (dataChannel.bufferedAmount <= BUFFER_HIGH_WATER_MARK || signal?.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      dataChannel.removeEventListener('bufferedamountlow', onLow);
      dataChannel.removeEventListener('close', onClose);
      dataChannel.removeEventListener('error', onError);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const onLow = () => {
      cleanup();
      resolve();
    };

    const onClose = () => {
      cleanup();
      reject(new Error('DataChannel closed while draining buffer'));
    };

    const onError = () => {
      cleanup();
      reject(new Error('DataChannel error while draining buffer'));
    };

    const onAbort = () => {
      cleanup();
      resolve();
    };

    dataChannel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;
    dataChannel.addEventListener('bufferedamountlow', onLow);
    dataChannel.addEventListener('close', onClose);
    dataChannel.addEventListener('error', onError);
    if (signal) signal.addEventListener('abort', onAbort);

    if (dataChannel.bufferedAmount <= BUFFER_LOW_WATER_MARK) {
      cleanup();
      resolve();
    }
  });
};

const safeSend = (dataChannel, payload, signal) => {
  if (signal?.aborted || !dataChannel || dataChannel.readyState !== 'open') {
    return false;
  }
  dataChannel.send(payload);
  return true;
};

/**
 * Streams files in strict sequential packet order [packetIndex][IV][ciphertext]
 * with 2-chunk lookahead pipelining and SCTP-safe chunk sizing.
 */
export const sendFilesOverChannel = async ({
  dataChannel,
  peerConnection,
  fileEntries,
  aesKey,
  onProgress,
  signal,
}) => {
  await waitForChannelOpen(dataChannel, 20000);

  const effectiveChunkSize = getEffectiveChunkSize(peerConnection);
  const totalBytes = fileEntries.reduce((sum, entry) => sum + entry.file.size, 0);
  const totalChunks = fileEntries.reduce(
    (sum, entry) => sum + Math.max(1, Math.ceil(entry.file.size / effectiveChunkSize)),
    0
  );

  let bytesSent = 0;
  let chunksSent = 0;
  const startTime = performance.now();

  const prepareEncryptedSlice = async (file, offset, packetIndex) => {
    const slice = file.slice(offset, offset + effectiveChunkSize);
    const plainBuffer = await slice.arrayBuffer();
    const encryptedFrame = await encryptChunk(aesKey, plainBuffer, packetIndex);
    return {
      packetIndex,
      plainLength: plainBuffer.byteLength,
      encryptedFrame,
    };
  };

  for (let fileIndex = 0; fileIndex < fileEntries.length; fileIndex += 1) {
    const { file, sha256Hash } = fileEntries[fileIndex];
    const safeName = sanitizeFileName(file.name);
    const fileTotalChunks = Math.max(1, Math.ceil(file.size / effectiveChunkSize));

    if (signal?.aborted || dataChannel.readyState !== 'open') {
      if (dataChannel.readyState === 'open') {
        try {
          dataChannel.send(JSON.stringify({ type: 'TRANSFER_ABORT', reason: 'Cancelled by peer' }));
        } catch {
          // Ignore send errors on closed channel
        }
      }
      return { aborted: true };
    }

    const startSent = safeSend(
      dataChannel,
      JSON.stringify({
        type: 'FILE_START',
        fileIndex,
        fileName: safeName,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
        sha256Hash: String(sha256Hash || '').toLowerCase(),
        totalChunks: fileTotalChunks,
        chunkSize: effectiveChunkSize,
      }),
      signal
    );
    if (!startSent) return { aborted: true };

    // 2-chunk lookahead prefetch queue preserving strict sequential packetIndex order
    const pipeline = [];
    let nextReadOffset = 0;
    let nextPacketIndex = 0;

    const enqueueNext = () => {
      if (nextReadOffset < file.size && !signal?.aborted) {
        const currentOffset = nextReadOffset;
        const currentIndex = nextPacketIndex;
        nextReadOffset += effectiveChunkSize;
        nextPacketIndex += 1;
        pipeline.push(prepareEncryptedSlice(file, currentOffset, currentIndex));
      }
    };

    enqueueNext();
    enqueueNext();

    while (pipeline.length > 0) {
      if (signal?.aborted || dataChannel.readyState !== 'open') {
        break;
      }

      if (dataChannel.bufferedAmount > BUFFER_HIGH_WATER_MARK) {
        await waitForBufferDrain(dataChannel, signal);
      }

      if (signal?.aborted || dataChannel.readyState !== 'open') {
        break;
      }

      const { plainLength, encryptedFrame } = await pipeline.shift();
      enqueueNext();

      if (signal?.aborted || dataChannel.readyState !== 'open') {
        break;
      }

      if (!safeSend(dataChannel, encryptedFrame, signal)) {
        break;
      }

      bytesSent += plainLength;
      chunksSent += 1;

      const elapsedSeconds = Math.max(0.001, (performance.now() - startTime) / 1000);
      const speedMBps = bytesSent / (1024 * 1024) / elapsedSeconds;
      const bytesPerSec = bytesSent / elapsedSeconds;
      const etaSeconds = bytesPerSec > 0 ? Math.max(0, (totalBytes - bytesSent) / bytesPerSec) : null;

      if (onProgress) {
        onProgress({
          currentFileName: safeName,
          currentFileIndex: fileIndex,
          totalFiles: fileEntries.length,
          bytesTransferred: bytesSent,
          totalBytes,
          chunksTransferred: chunksSent,
          totalChunks,
          bufferedAmount: dataChannel.bufferedAmount,
          speedMBps,
          elapsedSeconds,
          etaSeconds,
        });
      }
    }

    if (signal?.aborted || dataChannel.readyState !== 'open') {
      if (signal?.aborted && dataChannel.readyState === 'open') {
        try {
          dataChannel.send(JSON.stringify({ type: 'TRANSFER_ABORT', reason: 'Cancelled by peer' }));
        } catch {
          // Ignore send errors when channel closes concurrently
        }
      }
      return { aborted: true };
    }

    if (
      !safeSend(
        dataChannel,
        JSON.stringify({
          type: 'FILE_END',
          fileIndex,
          fileName: safeName,
          sha256Hash: String(sha256Hash || '').toLowerCase(),
        }),
        signal
      )
    ) {
      return { aborted: true };
    }
  }

  safeSend(
    dataChannel,
    JSON.stringify({
      type: 'BATCH_COMPLETE',
      totalFiles: fileEntries.length,
    }),
    signal
  );

  return { aborted: false };
};

/**
 * Prompts for native disk handles inside a user gesture when File System Access API
 * is available. Falls back gracefully to Blob streaming when unsupported.
 */
export const prepareDiskWriters = async (files) => {
  const writers = new Map();

  if (typeof window === 'undefined') {
    return writers;
  }

  if (files.length === 1 && typeof window.showSaveFilePicker === 'function') {
    const safeName = sanitizeFileName(files[0].fileName);
    const handle = await window.showSaveFilePicker({
      suggestedName: safeName,
    });
    const writable = await handle.createWritable();
    writers.set(0, { mode: 'fsa', writable, fileName: safeName });
    return writers;
  }

  if (files.length > 1 && typeof window.showDirectoryPicker === 'function') {
    const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
    for (let i = 0; i < files.length; i += 1) {
      const safeName = sanitizeFileName(files[i].fileName);
      const fileHandle = await dirHandle.getFileHandle(safeName, { create: true });
      const writable = await fileHandle.createWritable();
      writers.set(i, { mode: 'fsa', writable, fileName: safeName });
    }
    return writers;
  }

  return writers;
};

const triggerBlobDownload = (chunks, fileName, mimeType) => {
  const blob = new Blob(chunks, { type: mimeType || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = sanitizeFileName(fileName);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 10000);
};

/**
 * Attaches a sequential decrypt-verify-hash-write pipeline to an incoming RTCDataChannel.
 * Enforces strict packetIndex ordering and isolates JSON control frames from file bytes.
 */
export const attachReceiverStream = ({
  dataChannel,
  aesKey,
  expectedFiles,
  preopenedWriters,
  onProgress,
  onComplete,
  onCancel,
  onError,
}) => {
  const totalBytes = expectedFiles.reduce((sum, f) => sum + f.fileSize, 0);
  let totalChunks = expectedFiles.reduce(
    (sum, f) => sum + Math.max(1, Math.ceil(f.fileSize / CHUNK_SIZE)),
    0
  );

  let bytesReceived = 0;
  let chunksReceived = 0;
  const startTime = performance.now();

  let activeFile = null;
  let activeWriter = null;
  let activeFallbackChunks = null;
  let activeHasher = null;
  let expectedPacketIndex = 0;
  let aborted = false;
  const verificationResults = [];

  let processingQueue = Promise.resolve();

  const abortAllWriters = async () => {
    aborted = true;
    if (activeWriter) {
      await activeWriter.abort().catch(() => {});
      activeWriter = null;
    }
    if (preopenedWriters) {
      for (const entry of preopenedWriters.values()) {
        if (entry?.writable) {
          await entry.writable.abort().catch(() => {});
        }
      }
      preopenedWriters.clear();
    }
    activeFallbackChunks = null;
    activeFile = null;
    activeHasher = null;
    expectedPacketIndex = 0;
  };

  const toArrayBuffer = async (rawData) => {
    if (rawData instanceof ArrayBuffer) return rawData;
    if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
      return rawData.arrayBuffer();
    }
    if (ArrayBuffer.isView(rawData)) {
      return rawData.buffer.slice(rawData.byteOffset, rawData.byteOffset + rawData.byteLength);
    }
    throw new Error('Unsupported binary packet type received');
  };

  const processMessage = async (data) => {
    if (aborted) return;

    // Strictly isolate JSON control frames from binary file packets
    if (typeof data === 'string') {
      const control = JSON.parse(data);

      if (control.type === 'FILE_START') {
        activeFile = {
          ...control,
          fileName: sanitizeFileName(control.fileName),
        };
        activeHasher = new Sha256Hasher();
        expectedPacketIndex = 0;

        if (Number.isFinite(control.chunkSize) && control.chunkSize > 0) {
          totalChunks = expectedFiles.reduce(
            (sum, f) => sum + Math.max(1, Math.ceil(f.fileSize / control.chunkSize)),
            0
          );
        }

        const preset = preopenedWriters?.get(control.fileIndex);
        if (preset?.mode === 'fsa') {
          activeWriter = preset.writable;
          activeFallbackChunks = null;
        } else {
          activeWriter = null;
          activeFallbackChunks = [];
        }
        return;
      }

      if (control.type === 'FILE_END') {
        if (!activeFile || !activeHasher) return;

        if (
          Number.isFinite(activeFile.totalChunks) &&
          expectedPacketIndex !== activeFile.totalChunks
        ) {
          throw new Error(
            `Incomplete file stream: expected ${activeFile.totalChunks} packets, received ${expectedPacketIndex}`
          );
        }

        const computedHash = activeHasher.digestHex().toLowerCase();
        const expectedHash = String(control.sha256Hash || activeFile.sha256Hash || '').toLowerCase();
        const verified = computedHash === expectedHash;

        if (activeWriter) {
          await activeWriter.close();
          preopenedWriters?.delete(activeFile.fileIndex);
        } else if (activeFallbackChunks) {
          triggerBlobDownload(activeFallbackChunks, activeFile.fileName, activeFile.mimeType);
        }

        verificationResults.push({
          fileName: activeFile.fileName,
          fileSize: activeFile.fileSize,
          expectedHash,
          actualHash: computedHash,
          verified,
        });

        activeFile = null;
        activeWriter = null;
        activeFallbackChunks = null;
        activeHasher = null;
        expectedPacketIndex = 0;
        return;
      }

      if (control.type === 'BATCH_COMPLETE' || control.type === 'TRANSFER_COMPLETE') {
        const allVerified =
          verificationResults.length > 0 && verificationResults.every((r) => r.verified);
        if (onComplete) {
          onComplete({
            verificationResults,
            allVerified,
            bytesReceived,
            chunksReceived,
          });
        }
        return;
      }

      if (control.type === 'TRANSFER_ABORT') {
        await abortAllWriters();
        if (onCancel) {
          onCancel(control.reason || 'Transfer cancelled by peer');
        }
        return;
      }
      return;
    }

    if (!activeFile || !activeHasher) {
      return;
    }

    const packetBuffer = await toArrayBuffer(data);
    const { packetIndex, plainBuffer } = await decryptChunk(aesKey, packetBuffer);
    if (aborted) return;

    if (packetIndex !== expectedPacketIndex) {
      throw new Error(
        `Packet ordering error: expected packet ${expectedPacketIndex}, received ${packetIndex}`
      );
    }
    expectedPacketIndex += 1;

    const plainBytes = new Uint8Array(plainBuffer);
    activeHasher.update(plainBytes);

    if (activeWriter) {
      await activeWriter.write(plainBytes);
    } else if (activeFallbackChunks) {
      activeFallbackChunks.push(plainBytes);
    }

    bytesReceived += plainBytes.byteLength;
    chunksReceived += 1;

    const elapsedSeconds = Math.max(0.001, (performance.now() - startTime) / 1000);
    const speedMBps = bytesReceived / (1024 * 1024) / elapsedSeconds;
    const bytesPerSec = bytesReceived / elapsedSeconds;
    const etaSeconds = bytesPerSec > 0 ? Math.max(0, (totalBytes - bytesReceived) / bytesPerSec) : null;

    if (onProgress) {
      onProgress({
        currentFileName: activeFile.fileName,
        currentFileIndex: activeFile.fileIndex,
        totalFiles: expectedFiles.length,
        bytesTransferred: bytesReceived,
        totalBytes,
        chunksTransferred: chunksReceived,
        totalChunks,
        speedMBps,
        elapsedSeconds,
        etaSeconds,
        storageMode: activeWriter ? 'disk-stream' : 'blob-fallback',
      });
    }
  };

  dataChannel.onmessage = (event) => {
    if (aborted) return;
    processingQueue = processingQueue
      .then(() => processMessage(event.data))
      .catch(async (err) => {
        if (aborted) return;
        await abortAllWriters();
        if (onError) {
          onError(err);
        }
      });
  };

  return {
    abort: abortAllWriters,
  };
};
