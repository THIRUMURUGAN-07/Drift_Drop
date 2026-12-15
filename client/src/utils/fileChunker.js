import { Sha256Hasher, decryptChunk, encryptChunk } from './crypto.js';

export const CHUNK_SIZE = 64 * 1024; // 64 KB
export const BUFFER_HIGH_WATER_MARK = 4 * 1024 * 1024; // 4 MB backpressure pause threshold
export const BUFFER_LOW_WATER_MARK = 1 * 1024 * 1024; // 1 MB resume threshold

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

/**
 * Waits until RTCDataChannel.bufferedAmount drops below the low-water mark
 * so multi-gigabyte streams never exhaust browser RAM.
 */
const waitForBufferDrain = (dataChannel) => {
  if (dataChannel.bufferedAmount <= BUFFER_HIGH_WATER_MARK) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      dataChannel.removeEventListener('bufferedamountlow', onLow);
      dataChannel.removeEventListener('close', onClose);
      dataChannel.removeEventListener('error', onError);
    };

    const onLow = () => {
      cleanup();
      resolve();
    };

    const onClose = () => {
      cleanup();
      reject(new Error('DataChannel closed while waiting for buffer drain'));
    };

    const onError = () => {
      cleanup();
      reject(new Error('DataChannel error while draining send buffer'));
    };

    dataChannel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;
    dataChannel.addEventListener('bufferedamountlow', onLow);
    dataChannel.addEventListener('close', onClose);
    dataChannel.addEventListener('error', onError);

    // Guard against buffer draining before listeners were attached
    if (dataChannel.bufferedAmount <= BUFFER_LOW_WATER_MARK) {
      cleanup();
      resolve();
    }
  });
};

/**
 * Streams an array of { file, sha256Hash } entries over an open RTCDataChannel,
 * encrypting every 64 KB slice with AES-256-GCM before transmission.
 */
export const sendFilesOverChannel = async ({
  dataChannel,
  fileEntries,
  aesKey,
  onProgress,
  signal,
}) => {
  const totalBytes = fileEntries.reduce((sum, entry) => sum + entry.file.size, 0);
  const totalChunks = fileEntries.reduce(
    (sum, entry) => sum + Math.max(1, Math.ceil(entry.file.size / CHUNK_SIZE)),
    0
  );

  let bytesSent = 0;
  let chunksSent = 0;
  const startTime = performance.now();

  for (let fileIndex = 0; fileIndex < fileEntries.length; fileIndex += 1) {
    const { file, sha256Hash } = fileEntries[fileIndex];
    const fileTotalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));

    if (signal?.aborted) {
      dataChannel.send(JSON.stringify({ type: 'TRANSFER_ABORT', reason: 'Cancelled by sender' }));
      throw new Error('Transfer cancelled by sender');
    }

    dataChannel.send(
      JSON.stringify({
        type: 'FILE_START',
        fileIndex,
        fileName: file.name,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
        sha256Hash,
        totalChunks: fileTotalChunks,
      })
    );

    let offset = 0;
    while (offset < file.size) {
      if (signal?.aborted) {
        dataChannel.send(JSON.stringify({ type: 'TRANSFER_ABORT', reason: 'Cancelled by sender' }));
        throw new Error('Transfer cancelled by sender');
      }

      if (dataChannel.readyState !== 'open') {
        throw new Error('Peer DataChannel disconnected during transfer');
      }

      if (dataChannel.bufferedAmount > BUFFER_HIGH_WATER_MARK) {
        await waitForBufferDrain(dataChannel);
      }

      const slice = file.slice(offset, offset + CHUNK_SIZE);
      const plainBuffer = await slice.arrayBuffer();
      const encryptedFrame = await encryptChunk(aesKey, plainBuffer);

      dataChannel.send(encryptedFrame);

      offset += plainBuffer.byteLength;
      bytesSent += plainBuffer.byteLength;
      chunksSent += 1;

      const elapsedSeconds = Math.max(0.001, (performance.now() - startTime) / 1000);
      const speedMBps = bytesSent / (1024 * 1024) / elapsedSeconds;

      if (onProgress) {
        onProgress({
          currentFileName: file.name,
          currentFileIndex: fileIndex,
          totalFiles: fileEntries.length,
          bytesTransferred: bytesSent,
          totalBytes,
          chunksTransferred: chunksSent,
          totalChunks,
          bufferedAmount: dataChannel.bufferedAmount,
          speedMBps,
        });
      }
    }

    dataChannel.send(
      JSON.stringify({
        type: 'FILE_END',
        fileIndex,
        fileName: file.name,
        sha256Hash,
      })
    );
  }

  dataChannel.send(
    JSON.stringify({
      type: 'TRANSFER_COMPLETE',
      totalFiles: fileEntries.length,
    })
  );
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
 * Attaches a sequential decrypt-hash-write pipeline to an incoming RTCDataChannel.
 */
export const attachReceiverStream = ({
  dataChannel,
  aesKey,
  expectedFiles,
  preopenedWriters,
  onProgress,
  onComplete,
  onError,
}) => {
  const totalBytes = expectedFiles.reduce((sum, f) => sum + f.fileSize, 0);
  const totalChunks = expectedFiles.reduce(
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
  const verificationResults = [];

  // Serialize async decryption + disk writes so out-of-order awaits never corrupt files
  let processingQueue = Promise.resolve();

  const processMessage = async (data) => {
    if (typeof data === 'string') {
      const control = JSON.parse(data);

      if (control.type === 'FILE_START') {
        activeFile = {
          ...control,
          fileName: sanitizeFileName(control.fileName),
        };
        activeHasher = new Sha256Hasher();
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

        const actualHash = activeHasher.digestHex();
        const expectedHash = (activeFile.sha256Hash || '').toLowerCase();
        const verified = actualHash === expectedHash;

        if (activeWriter) {
          await activeWriter.close();
        } else if (activeFallbackChunks) {
          triggerBlobDownload(activeFallbackChunks, activeFile.fileName, activeFile.mimeType);
        }

        verificationResults.push({
          fileName: activeFile.fileName,
          fileSize: activeFile.fileSize,
          expectedHash,
          actualHash,
          verified,
        });

        activeFile = null;
        activeWriter = null;
        activeFallbackChunks = null;
        activeHasher = null;
        return;
      }

      if (control.type === 'TRANSFER_COMPLETE') {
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
        if (activeWriter) {
          await activeWriter.abort().catch(() => {});
        }
        throw new Error(control.reason || 'Transfer aborted by sender');
      }
      return;
    }

    // Binary encrypted chunk frame
    if (!activeFile || !activeHasher) {
      throw new Error('Received binary frame outside of an active file transfer');
    }

    const plainBuffer = await decryptChunk(aesKey, data);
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
        storageMode: activeWriter ? 'disk-stream' : 'blob-fallback',
      });
    }
  };

  dataChannel.onmessage = (event) => {
    processingQueue = processingQueue
      .then(() => processMessage(event.data))
      .catch(async (err) => {
        if (activeWriter) {
          await activeWriter.abort().catch(() => {});
          activeWriter = null;
        }
        if (onError) {
          onError(err);
        }
      });
  };
};
