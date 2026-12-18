import { TransferWorkerClient } from './workerClient.js';

// Dynamic SCTP-safe chunk sizing up to ~254 KB when negotiated (64 KB fallback minimum)
export const MIN_CHUNK_SIZE = 64 * 1024;
export const MAX_SCTP_CAP = 256 * 1024; // 262144 bytes
export const CHUNK_SIZE = MAX_SCTP_CAP - 2048;
export const BUFFER_LOW_WATER_MARK = 4 * 1024 * 1024; // 4 MB resume threshold
export const BUFFER_HIGH_WATER_MARK = 12 * 1024 * 1024; // 12 MB send queue ceiling
const PIPELINE_PREFETCH_LIMIT = 8;
const RECEIVER_WRITE_BATCH_BYTES = 4 * 1024 * 1024; // 4 MB batched disk writes
const UI_PROGRESS_THROTTLE_MS = 250;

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
  const maxMsg = peerConnection?.sctp?.maxMessageSize || MIN_CHUNK_SIZE;
  if (!Number.isFinite(maxMsg) || maxMsg <= 4096) {
    return MIN_CHUNK_SIZE;
  }
  if (maxMsg <= MIN_CHUNK_SIZE) {
    return Math.max(16 * 1024, Math.floor(maxMsg - 1024));
  }
  return Math.max(
    MIN_CHUNK_SIZE,
    Math.floor(Math.min(MAX_SCTP_CAP, maxMsg) - 2048)
  );
};

export const createPauseController = () => {
  let paused = false;
  let pausedStartedAt = 0;
  let accumulatedPausedMs = 0;
  let waiters = [];

  return {
    isPaused: () => paused,
    pause: () => {
      if (paused) return;
      paused = true;
      pausedStartedAt = performance.now();
    },
    resume: () => {
      if (!paused) return;
      paused = false;
      if (pausedStartedAt > 0) {
        accumulatedPausedMs += performance.now() - pausedStartedAt;
        pausedStartedAt = 0;
      }
      const pending = waiters;
      waiters = [];
      pending.forEach((fn) => fn());
    },
    getPausedMs: () => {
      if (paused && pausedStartedAt > 0) {
        return accumulatedPausedMs + (performance.now() - pausedStartedAt);
      }
      return accumulatedPausedMs;
    },
    waitIfPaused: (signal) => {
      if (!paused || signal?.aborted) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        const onAbort = () => {
          waiters = waiters.filter((w) => w !== done);
          resolve();
        };
        const done = () => {
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve();
        };
        waiters.push(done);
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    },
  };
};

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

      const pollTimer = setTimeout(done, 15);
      dataChannel.addEventListener('bufferedamountlow', done);
      dataChannel.addEventListener('close', done);
      dataChannel.addEventListener('error', done);
      if (signal) signal.addEventListener('abort', done);
    });
  }
};

export const safeSendControl = (dataChannel, payloadObj, signal) => {
  if (signal?.aborted || !dataChannel || dataChannel.readyState !== 'open') {
    return false;
  }
  try {
    dataChannel.send(JSON.stringify(payloadObj));
    return true;
  } catch {
    return false;
  }
};

const sendBinaryPacketSafe = async (dataChannel, packetBuffer, signal, pauseController) => {
  if (pauseController) {
    await pauseController.waitIfPaused(signal);
  }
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
 * High-speed Worker-accelerated sequential file streaming:
 * - Dynamic SCTP packet sizing up to ~254 KB (64 KB minimum fallback)
 * - 8-packet bounded worker lookahead ring with 4 MB bulk disk reads
 * - Event-driven 12 MB / 4 MB backpressure with Pause/Resume gating
 */
export const sendFilesOverChannel = async ({
  dataChannel: initialDataChannel,
  getChannel,
  peerConnection: initialPeerConnection,
  getPeerConnection,
  batchId,
  fileEntries,
  aesKey,
  pauseController,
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

  const workerClient = new TransferWorkerClient();
  let bytesSent = 0;
  let chunksSent = 0;
  let lastUiEmitAt = 0;
  const startTime = performance.now();

  const emitProgress = (fileName, fileIndex, force = false) => {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastUiEmitAt < UI_PROGRESS_THROTTLE_MS) return;
    lastUiEmitAt = now;

    const pausedMs = pauseController ? pauseController.getPausedMs() : 0;
    const elapsedSeconds = Math.max(0.001, (now - startTime - pausedMs) / 1000);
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

  try {
    await workerClient.initSender(aesKey);

    for (let fileIndex = 0; fileIndex < fileEntries.length; fileIndex += 1) {
      if (pauseController) {
        await pauseController.waitIfPaused(signal);
      }

      const { file, sha256Hash } = fileEntries[fileIndex];
      const safeName = sanitizeFileName(file.name);
      const fileTotalChunks = Math.max(1, Math.ceil(file.size / effectiveChunkSize));

      if (signal?.aborted || dataChannel.readyState !== 'open') {
        if (dataChannel.readyState === 'open') {
          safeSendControl(dataChannel, { type: 'TRANSFER_ABORT', batchId, reason: 'Cancelled by peer' });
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

      let nextOffset = 0;
      let nextPacketIndex = 0;
      const inFlightQueue = [];

      const fillPrefetchQueue = () => {
        while (
          !signal?.aborted &&
          !(pauseController && pauseController.isPaused()) &&
          nextOffset < file.size &&
          inFlightQueue.length < PIPELINE_PREFETCH_LIMIT
        ) {
          const length = Math.min(effectiveChunkSize, file.size - nextOffset);
          const packetPromise = workerClient.encryptSlice({
            file,
            offset: nextOffset,
            length,
            packetIndex: nextPacketIndex,
          });
          inFlightQueue.push({
            packetIndex: nextPacketIndex,
            promise: packetPromise,
          });
          nextOffset += length;
          nextPacketIndex += 1;
        }
      };

      fillPrefetchQueue();

      while (inFlightQueue.length > 0 || nextOffset < file.size) {
        if (pauseController) {
          await pauseController.waitIfPaused(signal);
        }
        if (signal?.aborted || dataChannel.readyState !== 'open') {
          break;
        }

        fillPrefetchQueue();
        if (inFlightQueue.length === 0) {
          continue;
        }

        const head = inFlightQueue.shift();
        const { plainByteLength, encryptedBuffer } = await head.promise;

        fillPrefetchQueue();

        if (signal?.aborted || dataChannel.readyState !== 'open') {
          break;
        }

        const sentOk = await sendBinaryPacketSafe(
          dataChannel,
          encryptedBuffer,
          signal,
          pauseController
        );
        if (!sentOk) {
          break;
        }

        bytesSent += plainByteLength;
        chunksSent += 1;
        emitProgress(safeName, fileIndex, nextOffset >= file.size && inFlightQueue.length === 0);
      }

      if (signal?.aborted || dataChannel.readyState !== 'open') {
        if (signal?.aborted && dataChannel.readyState === 'open') {
          safeSendControl(dataChannel, { type: 'TRANSFER_ABORT', batchId, reason: 'Cancelled by peer' });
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
  } finally {
    workerClient.terminate();
  }
};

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
 * Worker-offloaded decrypt + WASM verify + 4 MB batched async disk writer pipeline.
 * Decryption & network reception run concurrently with disk writes (zero per-packet disk stalls).
 */
export const attachReceiverStream = ({
  dataChannel,
  attachDirectOnMessage = true,
  aesKey,
  batchId,
  expectedFiles,
  preopenedWriters,
  pauseController,
  onRemotePause,
  onRemoteResume,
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
  let stagedChunks = [];
  let stagedBytes = 0;
  let diskWriteQueue = Promise.resolve();
  let diskWriteError = null;
  let lastStorageMode = 'blob-fallback';
  let aborted = false;
  const verificationResults = [];

  const workerClient = new TransferWorkerClient();
  let processingQueue = workerClient.initReceiver(aesKey);

  const enqueueStagedDiskFlush = (targetWriter) => {
    if (!targetWriter || stagedBytes === 0) return;
    const chunksToWrite = stagedChunks;
    const totalLength = stagedBytes;
    stagedChunks = [];
    stagedBytes = 0;

    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (let i = 0; i < chunksToWrite.length; i += 1) {
      merged.set(chunksToWrite[i], offset);
      offset += chunksToWrite[i].byteLength;
    }

    diskWriteQueue = diskWriteQueue
      .then(async () => {
        if (aborted) return;
        await targetWriter.write(merged);
      })
      .catch((err) => {
        diskWriteError = err;
      });
  };

  const emitProgress = (fileName, fileIndex, storageMode, force = false) => {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastUiEmitAt < UI_PROGRESS_THROTTLE_MS) return;
    lastUiEmitAt = now;

    const pausedMs = pauseController ? pauseController.getPausedMs() : 0;
    const elapsedSeconds = Math.max(0.001, (now - startTime - pausedMs) / 1000);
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
    stagedChunks = [];
    stagedBytes = 0;
    await diskWriteQueue.catch(() => {});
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
    workerClient.terminate();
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

      if (control.type === 'TRANSFER_PAUSE') {
        pauseController?.pause();
        onRemotePause?.(control);
        return;
      }

      if (control.type === 'TRANSFER_RESUME') {
        pauseController?.resume();
        onRemoteResume?.(control);
        return;
      }

      if (control.type === 'FILE_START') {
        activeFile = {
          ...control,
          fileName: sanitizeFileName(control.fileName),
        };
        stagedChunks = [];
        stagedBytes = 0;
        diskWriteError = null;
        diskWriteQueue = Promise.resolve();

        await workerClient.startReceiverFile(activeFile.sha256Hash);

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
        if (!activeFile) return;

        // Flush remaining staged bytes (< 4 MB) and wait for background disk writes to settle
        if (activeWriter) {
          enqueueStagedDiskFlush(activeWriter);
          await diskWriteQueue;
          if (diskWriteError) {
            throw diskWriteError;
          }
        }

        const expectedHash = String(control.sha256Hash || activeFile.sha256Hash || '').toLowerCase();
        const {
          computedHash,
          verified,
          packetCount,
        } = await workerClient.finalizeReceiverFile(expectedHash);

        if (
          Number.isFinite(activeFile.totalChunks) &&
          packetCount !== activeFile.totalChunks
        ) {
          throw new Error(
            `Incomplete file stream: expected ${activeFile.totalChunks} packets, received ${packetCount}`
          );
        }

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

        workerClient.terminate();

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

    if (!activeFile) {
      return;
    }

    const packetBuffer = await toArrayBuffer(data);
    const { plainBuffer } = await workerClient.decryptPacket(packetBuffer);
    if (aborted) return;

    const plainView = new Uint8Array(plainBuffer);

    if (activeWriter) {
      if (diskWriteError) {
        throw diskWriteError;
      }
      stagedChunks.push(plainView);
      stagedBytes += plainView.byteLength;
      if (stagedBytes >= RECEIVER_WRITE_BATCH_BYTES) {
        enqueueStagedDiskFlush(activeWriter);
      }
    } else if (activeFallbackChunks) {
      activeFallbackChunks.push(plainView);
    }

    bytesReceived += plainView.byteLength;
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
