import { Sha256Hasher, decryptChunk, encryptChunk } from './crypto.js';

// 64 KB plaintext per packet stays well under SCTP maxMessageSize across all browsers
export const CHUNK_SIZE = 64 * 1024;
export const BUFFER_LOW_WATER_MARK = 1 * 1024 * 1024; // 1 MB resume threshold
export const BUFFER_HIGH_WATER_MARK = 4 * 1024 * 1024; // 4 MB hard high-water cap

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
 * Builds an exact diagnostic timeout message from the latest WebRTC handshake state.
 */
export const formatHandshakeTimeoutError = (state) => {
  if (!state) {
    return 'Timed out waiting for peer tunnel to open (30s)';
  }
  if (!state.offerSent && !state.offerReceived) {
    return 'Timed out waiting for peer handshake offer';
  }
  if ((state.offerSent && !state.answerReceived) || (state.offerReceived && !state.answerSent)) {
    return 'Timed out waiting for peer handshake answer';
  }
  if (state.iceState === 'connected' || state.iceState === 'completed') {
    return 'Network path connected, but data channel failed to open';
  }
  if (
    state.iceState === 'checking' ||
    state.iceState === 'failed' ||
    state.iceState === 'disconnected' ||
    state.iceState === 'new'
  ) {
    return 'Direct peer connection blocked by network/firewall — a relay server may be required';
  }
  return 'Timed out waiting for peer tunnel to open (30s)';
};

/**
 * Waits for the live RTCDataChannel (resolved via getter so renegotiation swaps are tracked)
 * to enter 'open' state up to timeoutMs (default 30s), triggering iceRestart at 10s.
 */
export const waitForChannelOpen = (channelOrGetter, timeoutMs = 30000, options = {}) => {
  const { signal, onRetryIceRestart, getHandshakeState } = options;
  const resolveChannel = () =>
    typeof channelOrGetter === 'function' ? channelOrGetter() : channelOrGetter;

  if (signal?.aborted) {
    const abortErr = new Error('Transfer cancelled');
    abortErr.name = 'AbortError';
    return Promise.reject(abortErr);
  }

  const initialChannel = resolveChannel();
  if (initialChannel?.readyState === 'open') {
    return Promise.resolve(initialChannel);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let boundChannel = null;
    let iceRetryTriggered = false;

    const cleanupChannelListeners = () => {
      if (!boundChannel) return;
      boundChannel.removeEventListener('open', onChannelEvent);
      boundChannel.removeEventListener('close', onChannelClose);
      boundChannel.removeEventListener('error', onChannelEvent);
      boundChannel = null;
    };

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(iceRetryTimer);
      clearInterval(pollTimer);
      cleanupChannelListeners();
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finishResolve = (ch) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ch);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      const abortErr = new Error('Transfer cancelled');
      abortErr.name = 'AbortError';
      finishReject(abortErr);
    };

    const bindIfChanged = () => {
      const current = resolveChannel();
      if (!current) return null;
      if (current.readyState === 'open') {
        finishResolve(current);
        return current;
      }
      if (current !== boundChannel) {
        cleanupChannelListeners();
        boundChannel = current;
        boundChannel.addEventListener('open', onChannelEvent);
        boundChannel.addEventListener('close', onChannelClose);
        boundChannel.addEventListener('error', onChannelEvent);
      }
      return current;
    };

    const onChannelEvent = () => {
      const current = resolveChannel();
      if (current?.readyState === 'open') {
        finishResolve(current);
      }
    };

    const onChannelClose = () => {
      // Do not fail immediately if a renegotiation swaps in a new channel; let poll/timeout handle
      const current = resolveChannel();
      if (current && current !== boundChannel) {
        bindIfChanged();
      }
    };

    const iceRetryTimer =
      onRetryIceRestart && timeoutMs > 10000
        ? setTimeout(() => {
            if (settled || iceRetryTriggered || signal?.aborted) return;
            const current = resolveChannel();
            if (current?.readyState === 'open') {
              finishResolve(current);
              return;
            }
            iceRetryTriggered = true;
            Promise.resolve(onRetryIceRestart()).catch(() => {});
          }, 10000)
        : null;

    const timeoutTimer = setTimeout(() => {
      const current = resolveChannel();
      if (current?.readyState === 'open') {
        finishResolve(current);
        return;
      }
      const state = getHandshakeState ? getHandshakeState() : null;
      finishReject(new Error(formatHandshakeTimeoutError(state)));
    }, timeoutMs);

    const pollTimer = setInterval(() => {
      if (settled) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      bindIfChanged();
    }, 200);

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    bindIfChanged();
  });
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Hard high-water backpressure guard: waits until bufferedAmount + nextPacketBytes <= 4 MB,
 * combining bufferedamountlow events with a 25ms fallback poll in case a browser misses an event.
 */
const waitForBufferDrain = async (dataChannel, nextPacketBytes = 0, signal) => {
  dataChannel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;

  while (
    !signal?.aborted &&
    dataChannel.readyState === 'open' &&
    dataChannel.bufferedAmount + nextPacketBytes > BUFFER_HIGH_WATER_MARK
  ) {
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(pollTimer);
        dataChannel.removeEventListener('bufferedamountlow', done);
        dataChannel.removeEventListener('close', done);
        dataChannel.removeEventListener('error', done);
        if (signal) signal.removeEventListener('abort', done);
        resolve();
      };

      const pollTimer = setTimeout(done, 25);
      dataChannel.addEventListener('bufferedamountlow', done);
      dataChannel.addEventListener('close', done);
      dataChannel.addEventListener('error', done);
      if (signal) signal.addEventListener('abort', done);
    });
  }
};

const safeSendControl = (dataChannel, payloadObj, signal) => {
  if (signal?.aborted || !dataChannel || dataChannel.readyState !== 'open') {
    return false;
  }
  dataChannel.send(JSON.stringify(payloadObj));
  return true;
};

/**
 * Sends a single binary packet after ensuring buffer space, with one targeted 50ms drain
 * retry if the browser throws OperationError ("send queue is full").
 */
const sendBinaryPacketSafe = async (dataChannel, packetBuffer, signal) => {
  await waitForBufferDrain(dataChannel, packetBuffer.byteLength, signal);
  if (signal?.aborted || dataChannel.readyState !== 'open') {
    return false;
  }

  try {
    dataChannel.send(packetBuffer);
    return true;
  } catch (err) {
    const isQueueFull =
      err?.name === 'OperationError' ||
      String(err?.message || '').toLowerCase().includes('queue is full');

    if (!isQueueFull || signal?.aborted || dataChannel.readyState !== 'open') {
      throw err;
    }

    await sleep(50);
    await waitForBufferDrain(dataChannel, packetBuffer.byteLength, signal);
    if (signal?.aborted || dataChannel.readyState !== 'open') {
      return false;
    }
    dataChannel.send(packetBuffer);
    return true;
  }
};

/**
 * Streams files strictly sequentially in 64 KB SCTP-safe packets framed as
 * [4-byte packetIndex][12-byte IV][ciphertext] with hard 4 MB / 1 MB backpressure.
 */
export const sendFilesOverChannel = async ({
  dataChannel: initialDataChannel,
  getChannel,
  peerConnection: initialPeerConnection,
  getPeerConnection,
  batchId,
  fileEntries,
  aesKey,
  onChannelOpen,
  onRetryIceRestart,
  getHandshakeState,
  onProgress,
  signal,
}) => {
  const resolveChannel = () => (getChannel ? getChannel() : initialDataChannel);
  const dataChannel = await waitForChannelOpen(resolveChannel, 30000, {
    signal,
    onRetryIceRestart,
    getHandshakeState,
  });

  if (signal?.aborted || !dataChannel || dataChannel.readyState !== 'open') {
    return { aborted: true };
  }

  if (onChannelOpen) {
    onChannelOpen(dataChannel);
  }

  dataChannel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;

  const activePc = getPeerConnection ? getPeerConnection() : initialPeerConnection;
  const effectiveChunkSize = getEffectiveChunkSize(activePc);
  const totalBytes = fileEntries.reduce((sum, entry) => sum + entry.file.size, 0);
  const totalChunks = fileEntries.reduce(
    (sum, entry) => sum + Math.max(1, Math.ceil(entry.file.size / effectiveChunkSize)),
    0
  );

  let bytesSent = 0;
  let chunksSent = 0;
  let lastUiEmitAt = 0;
  const startTime = performance.now();

  const emitProgress = (fileName, fileIndex, force = false) => {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastUiEmitAt < 150) return;
    lastUiEmitAt = now;

    const elapsedSeconds = Math.max(0.001, (now - startTime) / 1000);
    const speedMBps = bytesSent / (1024 * 1024) / elapsedSeconds;
    const bytesPerSec = bytesSent / elapsedSeconds;
    const etaSeconds =
      bytesPerSec > 0 ? Math.max(0, (totalBytes - bytesSent) / bytesPerSec) : null;

    onProgress({
      batchId,
      currentFileName: fileName,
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
  };

  for (let fileIndex = 0; fileIndex < fileEntries.length; fileIndex += 1) {
    const { file, sha256Hash } = fileEntries[fileIndex];
    const safeName = sanitizeFileName(file.name);
    const fileTotalChunks = Math.max(1, Math.ceil(file.size / effectiveChunkSize));

    if (signal?.aborted || dataChannel.readyState !== 'open') {
      if (dataChannel.readyState === 'open') {
        try {
          dataChannel.send(JSON.stringify({ type: 'TRANSFER_ABORT', batchId, reason: 'Cancelled by peer' }));
        } catch {
          // Ignore send error on closing channel
        }
      }
      return { aborted: true };
    }

    const startSent = safeSendControl(
      dataChannel,
      {
        type: 'FILE_START',
        batchId,
        fileIndex,
        fileName: safeName,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
        sha256Hash: String(sha256Hash || '').toLowerCase(),
        totalChunks: fileTotalChunks,
        chunkSize: effectiveChunkSize,
      },
      signal
    );
    if (!startSent) return { aborted: true };

    let offset = 0;
    let packetIndex = 0;

    while (offset < file.size) {
      if (signal?.aborted || dataChannel.readyState !== 'open') {
        break;
      }

      const slice = file.slice(offset, offset + effectiveChunkSize);
      const plainBuffer = await slice.arrayBuffer();
      if (signal?.aborted || dataChannel.readyState !== 'open') {
        break;
      }

      const encryptedFrame = await encryptChunk(aesKey, plainBuffer, packetIndex);
      const sentOk = await sendBinaryPacketSafe(dataChannel, encryptedFrame, signal);
      if (!sentOk) {
        break;
      }

      offset += plainBuffer.byteLength;
      bytesSent += plainBuffer.byteLength;
      chunksSent += 1;
      packetIndex += 1;

      emitProgress(safeName, fileIndex, offset >= file.size);
    }

    if (signal?.aborted || dataChannel.readyState !== 'open') {
      if (signal?.aborted && dataChannel.readyState === 'open') {
        try {
          dataChannel.send(JSON.stringify({ type: 'TRANSFER_ABORT', batchId, reason: 'Cancelled by peer' }));
        } catch {
          // Ignore send error on closing channel
        }
      }
      return { aborted: true };
    }

    const endSent = safeSendControl(
      dataChannel,
      {
        type: 'FILE_END',
        batchId,
        fileIndex,
        fileName: safeName,
        sha256Hash: String(sha256Hash || '').toLowerCase(),
      },
      signal
    );
    if (!endSent) return { aborted: true };
  }

  // Ensure final 100% progress snapshot is emitted before BATCH_COMPLETE
  bytesSent = totalBytes;
  chunksSent = totalChunks;
  emitProgress(
    sanitizeFileName(fileEntries[fileEntries.length - 1]?.file?.name),
    fileEntries.length - 1,
    true
  );

  safeSendControl(
    dataChannel,
    {
      type: 'BATCH_COMPLETE',
      batchId,
      totalFiles: fileEntries.length,
    },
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
  attachDirectOnMessage = true,
  aesKey,
  batchId,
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
  let lastUiEmitAt = 0;
  const startTime = performance.now();

  let activeFile = null;
  let activeWriter = null;
  let activeFallbackChunks = null;
  let activeHasher = null;
  let expectedPacketIndex = 0;
  let lastStorageMode = 'blob-fallback';
  let aborted = false;
  const verificationResults = [];

  let processingQueue = Promise.resolve();

  const emitProgress = (fileName, fileIndex, storageMode, force = false) => {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastUiEmitAt < 150) return;
    lastUiEmitAt = now;

    const elapsedSeconds = Math.max(0.001, (now - startTime) / 1000);
    const speedMBps = bytesReceived / (1024 * 1024) / elapsedSeconds;
    const bytesPerSec = bytesReceived / elapsedSeconds;
    const etaSeconds =
      bytesPerSec > 0 ? Math.max(0, (totalBytes - bytesReceived) / bytesPerSec) : null;

    onProgress({
      batchId,
      currentFileName: fileName,
      currentFileIndex: fileIndex,
      totalFiles: expectedFiles.length,
      bytesTransferred: bytesReceived,
      totalBytes,
      chunksTransferred: chunksReceived,
      totalChunks,
      speedMBps,
      elapsedSeconds,
      etaSeconds,
      storageMode,
    });
  };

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
          lastStorageMode = 'disk-stream';
        } else {
          activeWriter = null;
          activeFallbackChunks = [];
          lastStorageMode = 'blob-fallback';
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

        emitProgress(
          activeFile.fileName,
          activeFile.fileIndex,
          activeWriter ? 'disk-stream' : 'blob-fallback',
          true
        );

        activeFile = null;
        activeWriter = null;
        activeFallbackChunks = null;
        activeHasher = null;
        expectedPacketIndex = 0;
        return;
      }

      if (control.type === 'BATCH_COMPLETE' || control.type === 'TRANSFER_COMPLETE') {
        bytesReceived = totalBytes;
        chunksReceived = totalChunks;
        emitProgress(
          sanitizeFileName(expectedFiles[expectedFiles.length - 1]?.fileName),
          expectedFiles.length - 1,
          lastStorageMode,
          true
        );

        const allVerified =
          verificationResults.length === expectedFiles.length &&
          verificationResults.every((r) => r.verified);

        if (onComplete) {
          onComplete({
            batchId,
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

    emitProgress(
      activeFile.fileName,
      activeFile.fileIndex,
      activeWriter ? 'disk-stream' : 'blob-fallback',
      false
    );
  };

  const handleMessage = (rawData) => {
    if (aborted) return;
    processingQueue = processingQueue
      .then(() => processMessage(rawData))
      .catch(async (err) => {
        if (aborted) return;
        await abortAllWriters();
        if (onError) {
          onError(err);
        }
      });
  };

  if (attachDirectOnMessage && dataChannel) {
    dataChannel.onmessage = (event) => {
      handleMessage(event.data);
    };
  }

  return {
    handleMessage,
    abort: abortAllWriters,
  };
};
