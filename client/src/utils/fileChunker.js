import { TransferWorkerClient } from './workerClient.js';
import {
  OpfsWorkerClient,
  estimateStorageAvailable,
  requestPersistentStorage,
} from './opfsClient.js';

// Bidirectional SCTP packet sizing up to 256 KB - 1024 B (64 KB fallback minimum)
export const MIN_CHUNK_SIZE = 64 * 1024;
export const MAX_SCTP_CAP = 256 * 1024; // 262144 bytes
export const CHUNK_SIZE = MAX_SCTP_CAP - 1024;
export const BUFFER_LOW_WATER_MARK = 8 * 1024 * 1024; // 8 MB resume threshold
export const BUFFER_HIGH_WATER_MARK = 14 * 1024 * 1024; // 14 MB send queue ceiling
const WORK_BATCH_SIZE = 6;
const RECEIVER_STANDARD_WRITE_BYTES = 8 * 1024 * 1024; // 8 MB staging buffer
const RECEIVER_LARGE_WRITE_BYTES = 16 * 1024 * 1024; // 16 MB staging buffer (>200 MB files)
const RECEIVER_LARGE_FILE_THRESHOLD = 200 * 1024 * 1024;
const MAX_PENDING_DISK_WRITES = 3;
const UI_PROGRESS_THROTTLE_MS = 250;
const RECEIVER_BATCH_COALESCE_MS = 4;
const ROLLING_SPEED_WINDOW_MS = 2000;

export const createRollingSpeedMeter = (windowMs = ROLLING_SPEED_WINDOW_MS) => {
  const samples = [];
  return {
    reset: (now, currentBytes) => {
      samples.length = 0;
      samples.push({ t: now, bytes: currentBytes });
    },
    record: (now, currentBytes, remainingBytes) => {
      samples.push({ t: now, bytes: currentBytes });
      const cutoff = now - windowMs;
      while (samples.length > 2 && samples[1].t <= cutoff) {
        samples.shift();
      }
      const oldest = samples[0];
      const dtSec = (now - oldest.t) / 1000;
      const dBytes = Math.max(0, currentBytes - oldest.bytes);
      const bytesPerSec = dtSec >= 0.05 ? dBytes / dtSec : 0;
      const speedMBps = bytesPerSec / (1024 * 1024);
      const etaSeconds =
        bytesPerSec > 0 ? Math.max(0, remainingBytes / bytesPerSec) : null;
      return { speedMBps, etaSeconds };
    },
  };
};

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

export const getEffectiveChunkSize = (peerConnection, peerMaxMessageSize = null) => {
  const localMax = peerConnection?.sctp?.maxMessageSize || MIN_CHUNK_SIZE;
  const safeLocal = Number.isFinite(localMax) && localMax > 4096 ? localMax : MIN_CHUNK_SIZE;
  const safeRemote =
    Number.isFinite(peerMaxMessageSize) && peerMaxMessageSize > 4096
      ? peerMaxMessageSize
      : safeLocal;

  const negotiatedMax = Math.min(safeLocal, safeRemote, MAX_SCTP_CAP);
  return Math.max(16 * 1024, Math.floor(negotiatedMax - 1024));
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

      const pollTimer = setTimeout(done, 10);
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

const sendPacketWithRetry = async (dataChannel, packetBuffer, signal, pauseController) => {
  const maxAttempts = 4; // Initial attempt + up to 3 targeted retries on queue full
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (pauseController) {
      await pauseController.waitIfPaused(signal);
    }
    if (signal?.aborted || dataChannel.readyState !== 'open') {
      return false;
    }

    if (dataChannel.bufferedAmount + packetBuffer.byteLength > BUFFER_HIGH_WATER_MARK) {
      await waitForBufferDrain(dataChannel, packetBuffer.byteLength, signal);
    }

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

      if (!isQueueFull || attempt === maxAttempts - 1 || signal?.aborted || dataChannel.readyState !== 'open') {
        throw err;
      }

      await sleep(40);
      await waitForBufferDrain(dataChannel, packetBuffer.byteLength, signal);
    }
  }
  return false;
};

/**
 * High-speed single-pass encrypted streaming engine with optional packet-level resume:
 * - Single-pass on-the-fly WASM hashing (zero pre-read wait on large files)
 * - 16 MB double-buffered worker disk reads + 6-chunk parallel crypto batches
 * - Bidirectional SCTP sizing + 14 MB / 8 MB tight synchronous drain loop
 */
export const sendFilesOverChannel = async ({
  dataChannel: initialDataChannel,
  getChannel,
  peerConnection: initialPeerConnection,
  getPeerConnection,
  getPeerMaxMessageSize,
  batchId,
  fileEntries,
  aesKey,
  pauseController,
  resumeState = null,
  onFileStarted,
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
    return { aborted: true, reason: 'Channel closed before transfer started' };
  }

  if (onChannelOpen) {
    onChannelOpen(dataChannel);
  }

  dataChannel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;

  const activePc = getPeerConnection ? getPeerConnection() : initialPeerConnection;
  const peerMax = getPeerMaxMessageSize ? getPeerMaxMessageSize() : null;
  const effectiveChunkSize = resumeState?.chunkSize || getEffectiveChunkSize(activePc, peerMax);

  const totalBytes = fileEntries.reduce((sum, entry) => sum + entry.file.size, 0);
  const totalChunks = fileEntries.reduce(
    (sum, entry) =>
      sum + (entry.file.size === 0 ? 0 : Math.ceil(entry.file.size / effectiveChunkSize)),
    0
  );

  const workerClient = new TransferWorkerClient();
  let bytesSent = resumeState?.resumeFromBytes || 0;
  let chunksSent = resumeState?.resumeFromPacket || 0;
  let lastUiEmitAt = 0;
  let wasPaused = false;
  const startTime = performance.now();
  const speedMeter = createRollingSpeedMeter(ROLLING_SPEED_WINDOW_MS);
  speedMeter.reset(startTime, bytesSent);

  const emitProgress = (fileName, fileIndex, force = false) => {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastUiEmitAt < UI_PROGRESS_THROTTLE_MS) return;
    lastUiEmitAt = now;

    const pausedMs = pauseController ? pauseController.getPausedMs() : 0;
    const elapsedSeconds = Math.max(0.001, (now - startTime - pausedMs) / 1000);
    const { speedMBps, etaSeconds } = speedMeter.record(
      now,
      bytesSent,
      Math.max(0, totalBytes - bytesSent)
    );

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

    const startFileIndex = resumeState?.fileIndex || 0;

    for (let fileIndex = startFileIndex; fileIndex < fileEntries.length; fileIndex += 1) {
      if (pauseController) {
        await pauseController.waitIfPaused(signal);
      }

      const { file } = fileEntries[fileIndex];
      const safeName = sanitizeFileName(file.name);
      const fileId = `${batchId}-${fileIndex}`;

      if (!file || file.size < 0) {
        throw new Error(`Invalid file payload for "${safeName}"`);
      }

      if (signal?.aborted || dataChannel.readyState !== 'open') {
        if (signal?.aborted && dataChannel.readyState === 'open') {
          safeSendControl(dataChannel, { type: 'TRANSFER_ABORT', batchId, reason: 'Cancelled by peer' });
        }
        return {
          aborted: true,
          reason: signal?.aborted ? 'Cancelled by sender' : 'Connection lost mid-transfer',
        };
      }

      const isResumingThisFile =
        Boolean(resumeState) &&
        fileIndex === resumeState.fileIndex &&
        resumeState.fileId === fileId &&
        resumeState.resumeFromPacket > 0;

      const { ivBase, totalPackets } = await workerClient.startSenderFile({
        file,
        chunkSize: effectiveChunkSize,
        resumeFromPacket: isResumingThisFile ? resumeState.resumeFromPacket : 0,
        existingIvBase: isResumingThisFile ? resumeState.ivBase : null,
      });

      if (onFileStarted) {
        onFileStarted({
          fileId,
          fileIndex,
          chunkSize: effectiveChunkSize,
          ivBase,
          totalPackets,
        });
      }

      const startSent = safeSendControl(
        dataChannel,
        {
          type: 'FILE_START',
          batchId,
          fileId,
          fileIndex,
          fileName: safeName,
          fileSize: file.size,
          mimeType: file.type || 'application/octet-stream',
          totalPackets,
          totalChunks: totalPackets,
          chunkSize: effectiveChunkSize,
          ivBase,
          resumedFromPacket: isResumingThisFile ? resumeState.resumeFromPacket : 0,
        },
        signal
      );
      if (!startSent) {
        return { aborted: true, reason: 'Connection closed before starting file' };
      }

      let fileDone = false;
      let expectedHash = '';
      let nextBatchPromise = workerClient.encryptBatch(WORK_BATCH_SIZE);

      while (nextBatchPromise) {
        if (pauseController) {
          if (pauseController.isPaused()) wasPaused = true;
          await pauseController.waitIfPaused(signal);
          if (wasPaused) {
            wasPaused = false;
            speedMeter.reset(performance.now(), bytesSent);
          }
        }
        if (signal?.aborted || dataChannel.readyState !== 'open') {
          break;
        }

        const batchResult = await nextBatchPromise;
        fileDone = Boolean(batchResult.done);
        if (batchResult.expectedHash) {
          expectedHash = batchResult.expectedHash;
        }

        nextBatchPromise =
          !fileDone && !signal?.aborted && !(pauseController && pauseController.isPaused())
            ? workerClient.encryptBatch(WORK_BATCH_SIZE)
            : null;

        const packets = batchResult.packets || [];
        let idx = 0;

        while (idx < packets.length) {
          if (pauseController) {
            await pauseController.waitIfPaused(signal);
          }
          if (signal?.aborted || dataChannel.readyState !== 'open') {
            break;
          }

          while (
            idx < packets.length &&
            !signal?.aborted &&
            !(pauseController && pauseController.isPaused()) &&
            dataChannel.readyState === 'open' &&
            dataChannel.bufferedAmount + packets[idx].encryptedBuffer.byteLength <= BUFFER_HIGH_WATER_MARK
          ) {
            const pkt = packets[idx];
            try {
              dataChannel.send(pkt.encryptedBuffer);
              bytesSent += pkt.plainByteLength;
              chunksSent += 1;
              idx += 1;
            } catch {
              break;
            }
          }

          emitProgress(safeName, fileIndex, fileDone && idx >= packets.length);

          if (idx < packets.length) {
            const pkt = packets[idx];
            const sentOk = await sendPacketWithRetry(
              dataChannel,
              pkt.encryptedBuffer,
              signal,
              pauseController
            );
            if (!sentOk) {
              break;
            }
            bytesSent += pkt.plainByteLength;
            chunksSent += 1;
            idx += 1;
            emitProgress(safeName, fileIndex, fileDone && idx >= packets.length);
          }
        }

        if (signal?.aborted || dataChannel.readyState !== 'open') {
          break;
        }

        if (!nextBatchPromise && !fileDone) {
          nextBatchPromise = workerClient.encryptBatch(WORK_BATCH_SIZE);
        }
      }

      if (signal?.aborted || dataChannel.readyState !== 'open') {
        if (signal?.aborted && dataChannel.readyState === 'open') {
          safeSendControl(dataChannel, { type: 'TRANSFER_ABORT', batchId, reason: 'Cancelled by peer' });
        }
        return {
          aborted: true,
          reason: signal?.aborted ? 'Cancelled by sender' : 'Connection lost mid-transfer',
        };
      }

      const endSent = safeSendControl(
        dataChannel,
        {
          type: 'FILE_END',
          batchId,
          fileId,
          fileIndex,
          fileName: safeName,
          expectedHash,
          sha256Hash: expectedHash,
          totalPackets,
          totalBytes: file.size,
        },
        signal
      );
      if (!endSent) {
        return { aborted: true, reason: 'Connection closed before finalizing file' };
      }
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

const deduplicateFileName = (rawName, usedNames) => {
  const safe = sanitizeFileName(rawName);
  const lowerKey = safe.toLowerCase();
  if (!usedNames.has(lowerKey)) {
    usedNames.add(lowerKey);
    return safe;
  }

  const dotIdx = safe.lastIndexOf('.');
  const base = dotIdx > 0 ? safe.slice(0, dotIdx) : safe;
  const ext = dotIdx > 0 ? safe.slice(dotIdx) : '';

  let counter = 1;
  while (counter < 10000) {
    const candidate = `${base} (${counter})${ext}`;
    const key = candidate.toLowerCase();
    if (!usedNames.has(key)) {
      usedNames.add(key);
      return candidate;
    }
    counter += 1;
  }
  const fallback = `${base}-${Date.now()}${ext}`;
  usedNames.add(fallback.toLowerCase());
  return fallback;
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
    const usedNames = new Set();
    for (let i = 0; i < files.length; i += 1) {
      const uniqueName = deduplicateFileName(files[i].fileName, usedNames);
      const fileHandle = await dirHandle.getFileHandle(uniqueName, { create: true });
      const writable = await fileHandle.createWritable();
      writers.set(i, { mode: 'fsa', writable, fileName: uniqueName });
    }
    return writers;
  }

  return writers;
};

export const checkMobileStorageQuota = async (totalBytes) => {
  await requestPersistentStorage();
  const est = await estimateStorageAvailable();
  if (!est) return { ok: true, available: null };
  const requiredWithHeadroom = totalBytes + 32 * 1024 * 1024;
  return {
    ok: est.available >= requiredWithHeadroom,
    available: est.available,
  };
};

const triggerBlobDownload = (blobOrChunks, fileName, mimeType) => {
  const blob =
    blobOrChunks instanceof Blob
      ? blobOrChunks
      : new Blob(blobOrChunks, { type: mimeType || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = sanitizeFileName(fileName);
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};

/**
 * Worker-offloaded parallel decrypt + WASM verify + FSA / Worker OPFS batched writer:
 * - Coalesces arriving binary frames (up to 6 packets or 4 ms) for parallel WebCrypto decryption
 * - Zero-copy buffer rotation across 8/16 MB staging buffers (max 3 pending writes)
 * - Supports true packet-level resume by keeping writer & live hasher intact across reconnects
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
  onFileResumeRequest,
  onProgress,
  onComplete,
  onCancel,
  onError,
}) => {
  const totalBytes = expectedFiles.reduce((sum, f) => sum + f.fileSize, 0);
  let totalChunks = expectedFiles.reduce(
    (sum, f) => sum + (f.fileSize === 0 ? 0 : Math.ceil(f.fileSize / CHUNK_SIZE)),
    0
  );

  let bytesReceived = 0;
  let chunksReceived = 0;
  let fileReceivedPackets = 0;
  let fileReceivedBytes = 0;
  let lastUiEmitAt = 0;
  const startTime = performance.now();
  const speedMeter = createRollingSpeedMeter(ROLLING_SPEED_WINDOW_MS);
  speedMeter.reset(startTime, 0);

  let activeFile = null;
  let activeWriter = null;
  let activeOpfsClient = null;
  let activeFallbackChunks = null;
  let stagingBuffer = null;
  let stagingBatchSize = RECEIVER_STANDARD_WRITE_BYTES;
  let stagingOffset = 0;
  const bufferPool = [];
  const pendingWrites = [];
  let diskWriteError = null;
  let lastStorageMode = 'blob-fallback';
  let aborted = false;
  const verificationResults = [];

  const workerClient = new TransferWorkerClient();
  let workerInitPromise = workerClient.initReceiver(aesKey);
  const eventQueue = [];
  let draining = false;
  let coalesceTimer = null;

  const acquireStagingBuffer = (size) => {
    while (bufferPool.length > 0) {
      const candidate = bufferPool.pop();
      if (candidate.byteLength === size) {
        return candidate;
      }
    }
    return new Uint8Array(size);
  };

  const enqueueDiskWrite = async (targetWriter, opfsClient, bufferObj, length, recycle = false) => {
    if ((!targetWriter && !opfsClient) || length === 0 || aborted) return;

    while (pendingWrites.length >= MAX_PENDING_DISK_WRITES && !aborted) {
      await pendingWrites[0];
    }
    if (aborted) return;

    let writePromise;
    if (opfsClient) {
      // Transfer full buffer ownership to OPFS worker for zero-copy createSyncAccessHandle write
      const backing = bufferObj.byteOffset === 0 && bufferObj.byteLength === bufferObj.buffer.byteLength
        ? bufferObj.buffer
        : bufferObj.buffer.slice(bufferObj.byteOffset, bufferObj.byteOffset + length);
      writePromise = opfsClient
        .write(backing, length)
        .catch((err) => {
          diskWriteError = err;
        })
        .finally(() => {
          const idx = pendingWrites.indexOf(writePromise);
          if (idx !== -1) pendingWrites.splice(idx, 1);
        });
    } else {
      const view = bufferObj.subarray(0, length);
      writePromise = targetWriter
        .write(view)
        .catch((err) => {
          diskWriteError = err;
        })
        .finally(() => {
          const idx = pendingWrites.indexOf(writePromise);
          if (idx !== -1) pendingWrites.splice(idx, 1);
          if (recycle && !aborted && bufferPool.length < MAX_PENDING_DISK_WRITES) {
            bufferPool.push(bufferObj);
          }
        });
    }

    pendingWrites.push(writePromise);
  };

  const flushStagingBuffer = async () => {
    if ((!activeWriter && !activeOpfsClient) || !stagingBuffer || stagingOffset === 0) return;
    const filledBuffer = stagingBuffer;
    const filledLen = stagingOffset;
    stagingBuffer = acquireStagingBuffer(stagingBatchSize);
    stagingOffset = 0;
    await enqueueDiskWrite(activeWriter, activeOpfsClient, filledBuffer, filledLen, true);
  };

  const awaitAllDiskWrites = async () => {
    if (pendingWrites.length > 0) {
      await Promise.all([...pendingWrites]);
    }
    if (diskWriteError) {
      throw diskWriteError;
    }
  };

  const emitProgress = (fileName, fileIndex, storageMode, force = false) => {
    if (!onProgress) return;
    const now = performance.now();
    if (!force && now - lastUiEmitAt < UI_PROGRESS_THROTTLE_MS) return;
    lastUiEmitAt = now;

    const pausedMs = pauseController ? pauseController.getPausedMs() : 0;
    const elapsedSeconds = Math.max(0.001, (now - startTime - pausedMs) / 1000);
    const { speedMBps, etaSeconds } = speedMeter.record(
      now,
      bytesReceived,
      Math.max(0, totalBytes - bytesReceived)
    );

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

  const clearCoalesceTimer = () => {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
  };

  const abortAllWriters = async () => {
    aborted = true;
    clearCoalesceTimer();
    eventQueue.length = 0;
    stagingBuffer = null;
    stagingOffset = 0;
    bufferPool.length = 0;
    await Promise.allSettled([...pendingWrites]);
    if (activeWriter) {
      await activeWriter.abort().catch(() => {});
      activeWriter = null;
    }
    if (activeOpfsClient) {
      await activeOpfsClient.abort();
      activeOpfsClient.terminate();
      activeOpfsClient = null;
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

  const processControlMessage = async (rawJson) => {
    const control = JSON.parse(rawJson);

    if (control.type === 'TRANSFER_PAUSE') {
      pauseController?.pause();
      onRemotePause?.(control);
      return;
    }

    if (control.type === 'TRANSFER_RESUME') {
      pauseController?.resume();
      speedMeter.reset(performance.now(), bytesReceived);
      onRemoteResume?.(control);
      return;
    }

    if (control.type === 'FILE_RESUME') {
      onFileResumeRequest?.(control);
      return;
    }

    if (control.type === 'FILE_START') {
      // If resuming the exact same open file from packet > 0, keep handle & hasher intact!
      if (
        activeFile &&
        activeFile.fileId &&
        control.fileId === activeFile.fileId &&
        Number(control.resumedFromPacket || 0) === fileReceivedPackets &&
        fileReceivedPackets > 0
      ) {
        speedMeter.reset(performance.now(), bytesReceived);
        return;
      }

      // Fresh start (or mismatch fallback): clean up any partial prior handle for this slot
      if (activeOpfsClient) {
        await activeOpfsClient.abort();
        activeOpfsClient.terminate();
        activeOpfsClient = null;
      }

      activeFile = {
        ...control,
        fileName: sanitizeFileName(control.fileName),
        expectedPackets: Number(control.totalPackets ?? control.totalChunks ?? 0),
        fileSize: Number(control.fileSize ?? 0),
      };
      fileReceivedPackets = 0;
      fileReceivedBytes = 0;
      stagingOffset = 0;
      diskWriteError = null;

      await workerClient.startReceiverFile({
        sha256Hash: activeFile.sha256Hash || '',
        expectedBytes: activeFile.fileSize,
        expectedPackets: activeFile.expectedPackets,
      });

      if (Number.isFinite(control.chunkSize) && control.chunkSize > 0) {
        totalChunks = expectedFiles.reduce(
          (sum, f) => sum + (f.fileSize === 0 ? 0 : Math.ceil(f.fileSize / control.chunkSize)),
          0
        );
      }

      const preset = preopenedWriters?.get(control.fileIndex);
      if (preset?.mode === 'fsa') {
        activeWriter = preset.writable;
        activeOpfsClient = null;
        activeFallbackChunks = null;
        lastStorageMode = 'fsa';
        stagingBatchSize =
          activeFile.fileSize > RECEIVER_LARGE_FILE_THRESHOLD
            ? RECEIVER_LARGE_WRITE_BYTES
            : RECEIVER_STANDARD_WRITE_BYTES;
        if (!stagingBuffer || stagingBuffer.byteLength !== stagingBatchSize) {
          bufferPool.length = 0;
          stagingBuffer = acquireStagingBuffer(stagingBatchSize);
        }
      } else {
        // Dedicated OPFS Web Worker using synchronous access handle (safe on iOS Safari, Firefox, Android)
        const opfs = new OpfsWorkerClient();
        const opened = await opfs.open(activeFile.fileName).catch(() => false);
        if (opened) {
          activeWriter = null;
          activeOpfsClient = opfs;
          activeFallbackChunks = null;
          lastStorageMode = 'opfs';
          stagingBatchSize =
            activeFile.fileSize > RECEIVER_LARGE_FILE_THRESHOLD
              ? RECEIVER_LARGE_WRITE_BYTES
              : RECEIVER_STANDARD_WRITE_BYTES;
          if (!stagingBuffer || stagingBuffer.byteLength !== stagingBatchSize) {
            bufferPool.length = 0;
            stagingBuffer = acquireStagingBuffer(stagingBatchSize);
          }
        } else {
          opfs.terminate();
          activeWriter = null;
          activeOpfsClient = null;
          stagingBuffer = null;
          activeFallbackChunks = [];
          lastStorageMode = 'blob-fallback';
        }
      }
      return;
    }

    if (control.type === 'FILE_END') {
      if (!activeFile) return;

      if (activeWriter || activeOpfsClient) {
        await flushStagingBuffer();
        await awaitAllDiskWrites();
      }

      const expectedHash = String(
        control.expectedHash || control.sha256Hash || activeFile.sha256Hash || ''
      ).toLowerCase();
      const expectedPackets = Number(
        control.totalPackets ?? activeFile.expectedPackets ?? activeFile.totalChunks ?? 0
      );
      const expectedBytes = Number(control.totalBytes ?? activeFile.fileSize ?? 0);

      const {
        computedHash,
        verified,
        packetMatch,
        byteMatch,
        hashMatch,
        packetCount,
        receivedBytes,
      } = await workerClient.finalizeReceiverFile({
        expectedHash,
        expectedPackets,
        expectedBytes,
      });

      if (!verified) {
        const failureDetail = !packetMatch
          ? `Incomplete file stream: expected ${expectedPackets} packets, received ${packetCount}`
          : !byteMatch
            ? `File byte length mismatch: expected ${expectedBytes} B, received ${receivedBytes} B`
            : !hashMatch
              ? `Integrity verification failed for ${activeFile.fileName}`
              : `Integrity verification failed for ${activeFile.fileName}`;

        await abortAllWriters();
        throw new Error(failureDetail);
      }

      // Capture finalMode BEFORE clearing handles so storage label is accurate
      const finalMode = activeOpfsClient
        ? 'opfs'
        : activeWriter
          ? 'fsa'
          : 'blob-fallback';
      const uiStorageMode =
        finalMode === 'fsa' || finalMode === 'opfs' ? 'disk-stream' : 'blob-fallback';
      lastStorageMode = finalMode;

      if (activeOpfsClient) {
        const clientToClose = activeOpfsClient;
        const { file: savedFile, tempKey } = await clientToClose.finalizeAndGetFile();
        triggerBlobDownload(savedFile, activeFile.fileName, activeFile.mimeType);
        activeOpfsClient = null;
        setTimeout(() => {
          clientToClose.deleteKey(tempKey).finally(() => clientToClose.terminate());
        }, 65000);
      } else if (activeWriter) {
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
        verified: true,
      });

      emitProgress(activeFile.fileName, activeFile.fileIndex, uiStorageMode, true);

      activeFile = null;
      activeWriter = null;
      activeOpfsClient = null;
      activeFallbackChunks = null;
      fileReceivedPackets = 0;
      fileReceivedBytes = 0;
      stagingOffset = 0;
      return;
    }

    if (control.type === 'BATCH_COMPLETE' || control.type === 'TRANSFER_COMPLETE') {
      bytesReceived = totalBytes;
      chunksReceived = totalChunks;
      const uiStorageMode =
        lastStorageMode === 'fsa' || lastStorageMode === 'opfs'
          ? 'disk-stream'
          : 'blob-fallback';
      emitProgress(
        sanitizeFileName(expectedFiles[expectedFiles.length - 1]?.fileName),
        expectedFiles.length - 1,
        uiStorageMode,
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
    }
  };

  const processBinaryBatch = async (rawItems) => {
    if (!activeFile || rawItems.length === 0 || aborted) return;

    const packetBuffers = await Promise.all(rawItems.map((item) => toArrayBuffer(item)));
    if (aborted) return;

    const { packets } = await workerClient.decryptBatch(packetBuffers);
    if (aborted) return;

    for (let i = 0; i < packets.length; i += 1) {
      const plainView = new Uint8Array(packets[i].plainBuffer);

      if (activeWriter || activeOpfsClient) {
        if (diskWriteError) {
          throw diskWriteError;
        }
        if (plainView.byteLength >= stagingBuffer.byteLength) {
          await flushStagingBuffer();
          await enqueueDiskWrite(activeWriter, activeOpfsClient, plainView, plainView.byteLength, false);
        } else {
          if (stagingOffset + plainView.byteLength > stagingBuffer.byteLength) {
            await flushStagingBuffer();
          }
          stagingBuffer.set(plainView, stagingOffset);
          stagingOffset += plainView.byteLength;
        }
      } else if (activeFallbackChunks) {
        activeFallbackChunks.push(plainView);
      }

      bytesReceived += plainView.byteLength;
      fileReceivedBytes += plainView.byteLength;
      chunksReceived += 1;
      fileReceivedPackets += 1;
    }

    const uiStorageMode =
      activeWriter || activeOpfsClient ? 'disk-stream' : 'blob-fallback';
    emitProgress(activeFile.fileName, activeFile.fileIndex, uiStorageMode, false);
  };

  const drainEventQueue = async () => {
    if (draining) return;
    draining = true;
    try {
      await workerInitPromise;
      while (eventQueue.length > 0 && !aborted) {
        const head = eventQueue[0];
        if (typeof head === 'string') {
          eventQueue.shift();
          await processControlMessage(head);
        } else {
          const binaryBatch = [];
          while (
            eventQueue.length > 0 &&
            typeof eventQueue[0] !== 'string' &&
            binaryBatch.length < WORK_BATCH_SIZE
          ) {
            binaryBatch.push(eventQueue.shift());
          }
          await processBinaryBatch(binaryBatch);
        }
      }
    } catch (err) {
      if (!aborted) {
        await abortAllWriters();
        if (onError) {
          onError(err);
        }
      }
    } finally {
      draining = false;
      if (eventQueue.length > 0 && !aborted) {
        drainEventQueue();
      }
    }
  };

  const handleMessage = (rawData) => {
    if (aborted) return;
    eventQueue.push(rawData);

    if (typeof rawData === 'string' || eventQueue.length >= WORK_BATCH_SIZE) {
      clearCoalesceTimer();
      if (!draining) {
        drainEventQueue();
      }
      return;
    }

    if (!draining && !coalesceTimer) {
      coalesceTimer = setTimeout(() => {
        coalesceTimer = null;
        if (!aborted && !draining && eventQueue.length > 0) {
          drainEventQueue();
        }
      }, RECEIVER_BATCH_COALESCE_MS);
    }
  };

  if (attachDirectOnMessage && dataChannel) {
    dataChannel.onmessage = (event) => {
      handleMessage(event.data);
    };
  }

  return {
    handleMessage,
    getResumeSnapshot: () => {
      if (!activeFile || aborted || fileReceivedPackets <= 0) return null;
      return {
        batchId,
        fileId: activeFile.fileId,
        fileIndex: activeFile.fileIndex,
        fileName: activeFile.fileName,
        fileSize: activeFile.fileSize,
        chunkSize: activeFile.chunkSize,
        resumeFromPacket: fileReceivedPackets,
        resumeFromBytes: fileReceivedBytes,
      };
    },
    abort: abortAllWriters,
  };
};
