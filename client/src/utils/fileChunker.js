import { TransferWorkerClient } from './workerClient.js';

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
const PERF_LOG_INTERVAL_MS = 2000;
const ROLLING_SPEED_WINDOW_MS = 2000;

const createRollingSpeedMeter = (windowMs = ROLLING_SPEED_WINDOW_MS) => {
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

const toMBps = (bytes, ms) => (ms > 0 && bytes > 0 ? Number((bytes / (1024 * 1024) / (ms / 1000)).toFixed(2)) : 0);

const buildPerfRow = async ({
  direction,
  status,
  getTransportStats,
  chunkBytes,
  bufferedAmountBytes = 0,
  bufferWaitMs = 0,
  queueFullRetries = 0,
  readBytes = 0,
  readMs = 0,
  cryptoBytes = 0,
  cryptoMs = 0,
  sendMBps = 0,
  writeBytes = 0,
  writeMs = 0,
  decryptBatchCount = 0,
  decryptPacketCount = 0,
  storageMode = 'n/a',
  bytesSent = 0,
  bytesReceived = 0,
}) => {
  const net = getTransportStats ? await getTransportStats().catch(() => null) : null;
  return {
    direction,
    status,
    route: net?.route || 'unknown',
    protocol: net?.protocol || 'unknown',
    relayProtocol: net?.relayProtocol || 'n/a',
    remoteRelayProtocol: net?.remoteRelayProtocol || 'n/a',
    localType: net?.localType || 'unknown',
    remoteType: net?.remoteType || 'unknown',
    rttMs: net?.rttMs ?? null,
    availableOutgoingBitrateMbps: net?.availableOutgoingBitrateMbps ?? null,
    packetsLost: net?.packetsLost ?? null,
    retransmits: net?.retransmits ?? 0,
    sctpMaxMessageSize: net?.sctpMaxMessageSize ?? null,
    chunkBytes,
    bufferedAmountMB: Number((bufferedAmountBytes / (1024 * 1024)).toFixed(2)),
    bufferWaitMs: Math.round(bufferWaitMs),
    queueFullRetries,
    readMBps: toMBps(readBytes, readMs),
    cryptoMBps: toMBps(cryptoBytes, cryptoMs),
    sendMBps: Number((sendMBps || 0).toFixed(2)),
    writeMBps: toMBps(writeBytes, writeMs),
    packetsPerDecryptBatch:
      decryptBatchCount > 0 ? Number((decryptPacketCount / decryptBatchCount).toFixed(2)) : 0,
    storageMode,
    bytesSent,
    bytesReceived,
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

const sendPacketWithRetry = async (dataChannel, packetBuffer, signal, pauseController, perf) => {
  const maxAttempts = 4; // Initial attempt + up to 3 targeted retries on send-queue overflow
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (pauseController) {
      await pauseController.waitIfPaused(signal);
    }
    if (signal?.aborted || dataChannel.readyState !== 'open') {
      return false;
    }

    if (dataChannel.bufferedAmount + packetBuffer.byteLength > BUFFER_HIGH_WATER_MARK) {
      const waitStart = performance.now();
      await waitForBufferDrain(dataChannel, packetBuffer.byteLength, signal);
      if (perf) perf.bufferWaitMs += performance.now() - waitStart;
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

      if (perf) perf.queueFullRetries += 1;
      await sleep(40);
      const waitStart = performance.now();
      await waitForBufferDrain(dataChannel, packetBuffer.byteLength, signal);
      if (perf) perf.bufferWaitMs += performance.now() - waitStart;
    }
  }
  return false;
};

/**
 * Maximum-speed single-pass encrypted streaming engine:
 * - Single-pass on-the-fly WASM hashing (zero pre-read wait on large files)
 * - 16 MB double-buffered worker disk reads + 6-chunk parallel WebCrypto batches
 * - Bidirectional SCTP sizing + 14 MB / 8 MB tight synchronous drain loop
 */
export const sendFilesOverChannel = async ({
  dataChannel: initialDataChannel,
  getChannel,
  peerConnection: initialPeerConnection,
  getPeerConnection,
  getPeerMaxMessageSize,
  getTransportStats,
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
  const peerMax = getPeerMaxMessageSize ? getPeerMaxMessageSize() : null;
  const effectiveChunkSize = getEffectiveChunkSize(activePc, peerMax);

  const totalBytes = fileEntries.reduce((sum, entry) => sum + entry.file.size, 0);
  const totalChunks = fileEntries.reduce(
    (sum, entry) => sum + Math.max(1, Math.ceil(entry.file.size / effectiveChunkSize)),
    0
  );

  const workerClient = new TransferWorkerClient();
  let bytesSent = 0;
  let chunksSent = 0;
  let lastUiEmitAt = 0;
  let lastPerfLogAt = 0;
  let lastSpeedMBps = 0;
  let wasPaused = false;
  const startTime = performance.now();
  const speedMeter = createRollingSpeedMeter(ROLLING_SPEED_WINDOW_MS);
  speedMeter.reset(startTime, 0);

  const perf = {
    readMs: 0,
    readBytes: 0,
    cryptoMs: 0,
    cryptoBytes: 0,
    bufferWaitMs: 0,
    queueFullRetries: 0,
  };
  let finalStatus = 'COMPLETED';

  const emitPerfSnapshot = async (statusLabel, asTable = false) => {
    const row = await buildPerfRow({
      direction: 'outgoing',
      status: statusLabel,
      getTransportStats,
      chunkBytes: effectiveChunkSize,
      bufferedAmountBytes: dataChannel.bufferedAmount || 0,
      bufferWaitMs: perf.bufferWaitMs,
      queueFullRetries: perf.queueFullRetries,
      readBytes: perf.readBytes,
      readMs: perf.readMs,
      cryptoBytes: perf.cryptoBytes,
      cryptoMs: perf.cryptoMs,
      sendMBps: lastSpeedMBps,
      storageMode: 'sender-file',
      bytesSent,
      bytesReceived: 0,
    });
    if (asTable) {
      console.info('[PERF] Final sender benchmark:');
      console.table([row]);
    } else {
      console.debug('[PERF]', row);
    }
  };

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
    lastSpeedMBps = speedMBps;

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

    if (now - lastPerfLogAt >= PERF_LOG_INTERVAL_MS) {
      lastPerfLogAt = now;
      emitPerfSnapshot('IN_PROGRESS', false).catch(() => {});
    }
  };

  try {
    await workerClient.initSender(aesKey);

    for (let fileIndex = 0; fileIndex < fileEntries.length; fileIndex += 1) {
      if (pauseController) {
        await pauseController.waitIfPaused(signal);
      }

      const { file } = fileEntries[fileIndex];
      const safeName = sanitizeFileName(file.name);
      const fileId = `${batchId}-${fileIndex}`;

      if (!file || file.size <= 0) {
        throw new Error(`Empty (0 B) file "${safeName}" cannot be transferred`);
      }

      if (signal?.aborted || dataChannel.readyState !== 'open') {
        if (dataChannel.readyState === 'open') {
          safeSendControl(dataChannel, { type: 'TRANSFER_ABORT', batchId, reason: 'Cancelled by peer' });
        }
        return { aborted: true };
      }

      const { ivBase, totalPackets } = await workerClient.startSenderFile({
        file,
        chunkSize: effectiveChunkSize,
        fileId,
      });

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
        },
        signal
      );
      if (!startSent) return { aborted: true };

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
        if (batchResult.stats) {
          perf.readMs += batchResult.stats.readMs || 0;
          perf.readBytes += batchResult.stats.readBytes || 0;
          perf.cryptoMs += batchResult.stats.cryptoMs || 0;
          perf.cryptoBytes += batchResult.stats.cryptoBytes || 0;
        }
        fileDone = Boolean(batchResult.done);
        if (batchResult.expectedHash) {
          expectedHash = batchResult.expectedHash;
        }

        // Overlap next 6-chunk encryption + 16 MB prefetch while draining current batch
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

          // Tight synchronous drain loop while safely below 14 MB high-water mark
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
              pauseController,
              perf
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
        finalStatus = signal?.aborted ? 'CANCELLED' : 'FAILED';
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

    finalStatus = 'COMPLETED';
    return { aborted: false };
  } catch (err) {
    finalStatus = signal?.aborted ? 'CANCELLED' : 'FAILED';
    throw err;
  } finally {
    await emitPerfSnapshot(finalStatus, true).catch(() => {});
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

const openOpfsTempWriter = async (fileName) => {
  try {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.getDirectory !== 'function'
    ) {
      return null;
    }
    const root = await navigator.storage.getDirectory();
    const tempKey = `dd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${sanitizeFileName(fileName)}`;
    const fileHandle = await root.getFileHandle(tempKey, { create: true });
    if (typeof fileHandle.createWritable !== 'function') {
      return null;
    }
    const writable = await fileHandle.createWritable();
    return { root, tempKey, fileHandle, writable };
  } catch {
    return null;
  }
};

const cleanupOpfsEntry = async (opfs) => {
  if (!opfs?.root || !opfs?.tempKey) return;
  try {
    await opfs.root.removeEntry(opfs.tempKey);
  } catch {
    // Ignore if already removed
  }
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
  // Keep URL alive 60s so slow mobile browsers finish handing off the download
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};

/**
 * Worker-offloaded parallel decrypt + WASM verify + contiguous 8/16 MB batched disk writer:
 * - Greedy 6-packet concurrent WebCrypto decryption batches
 * - Pre-allocated 8 MB (16 MB for >200 MB files) staging buffer with max 3 pending disk writes
 * - Strict 3-check verification: packet count, exact byte count, and SHA-256 hash
 */
export const attachReceiverStream = ({
  dataChannel,
  attachDirectOnMessage = true,
  getTransportStats,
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
  let lastPerfLogAt = 0;
  let lastSpeedMBps = 0;
  let lastChunkSize = CHUNK_SIZE;
  const startTime = performance.now();
  const speedMeter = createRollingSpeedMeter(ROLLING_SPEED_WINDOW_MS);
  speedMeter.reset(startTime, 0);

  const rxPerf = {
    cryptoMs: 0,
    cryptoBytes: 0,
    writeMs: 0,
    writeBytes: 0,
    decryptBatchCount: 0,
    decryptPacketCount: 0,
  };
  let perfFinalEmitted = false;

  const emitRxPerfSnapshot = async (statusLabel, asTable = false) => {
    if (asTable) {
      if (perfFinalEmitted) return;
      perfFinalEmitted = true;
    }
    const row = await buildPerfRow({
      direction: 'incoming',
      status: statusLabel,
      getTransportStats,
      chunkBytes: lastChunkSize,
      bufferedAmountBytes: dataChannel?.bufferedAmount || 0,
      cryptoBytes: rxPerf.cryptoBytes,
      cryptoMs: rxPerf.cryptoMs,
      sendMBps: lastSpeedMBps,
      writeBytes: rxPerf.writeBytes,
      writeMs: rxPerf.writeMs,
      decryptBatchCount: rxPerf.decryptBatchCount,
      decryptPacketCount: rxPerf.decryptPacketCount,
      storageMode: lastStorageMode,
      bytesSent: 0,
      bytesReceived,
    });
    if (asTable) {
      console.info('[PERF] Final receiver benchmark:');
      console.table([row]);
    } else {
      console.debug('[PERF]', row);
    }
  };

  let activeFile = null;
  let activeWriter = null;
  let activeOpfs = null;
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

  // Zero-copy staging buffer rotation: pass filled buffer straight to writer and return on settle
  const enqueueDiskWrite = async (targetWriter, bufferObj, length, recycle = false) => {
    if (!targetWriter || length === 0 || aborted) return;

    while (pendingWrites.length >= MAX_PENDING_DISK_WRITES && !aborted) {
      await pendingWrites[0];
    }
    if (aborted) return;

    const writeStart = performance.now();
    const view = bufferObj.subarray(0, length);

    const writePromise = targetWriter
      .write(view)
      .then(() => {
        rxPerf.writeMs += performance.now() - writeStart;
        rxPerf.writeBytes += length;
      })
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

    pendingWrites.push(writePromise);
  };

  const flushStagingBuffer = async (targetWriter) => {
    if (!targetWriter || !stagingBuffer || stagingOffset === 0) return;
    const filledBuffer = stagingBuffer;
    const filledLen = stagingOffset;
    stagingBuffer = acquireStagingBuffer(stagingBatchSize);
    stagingOffset = 0;
    await enqueueDiskWrite(targetWriter, filledBuffer, filledLen, true);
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
    lastSpeedMBps = speedMBps;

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

    if (now - lastPerfLogAt >= PERF_LOG_INTERVAL_MS) {
      lastPerfLogAt = now;
      emitRxPerfSnapshot('IN_PROGRESS', false).catch(() => {});
    }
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
    if (activeOpfs) {
      await cleanupOpfsEntry(activeOpfs);
      activeOpfs = null;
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
    emitRxPerfSnapshot('ABORTED', true).catch(() => {});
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

    if (control.type === 'FILE_START') {
      activeFile = {
        ...control,
        fileName: sanitizeFileName(control.fileName),
        expectedPackets: Number(control.totalPackets || control.totalChunks || 0),
        fileSize: Number(control.fileSize || 0),
      };
      stagingOffset = 0;
      diskWriteError = null;

      await workerClient.startReceiverFile({
        sha256Hash: activeFile.sha256Hash || '',
        expectedBytes: activeFile.fileSize,
        expectedPackets: activeFile.expectedPackets,
      });

      if (Number.isFinite(control.chunkSize) && control.chunkSize > 0) {
        lastChunkSize = control.chunkSize;
        totalChunks = expectedFiles.reduce(
          (sum, f) => sum + Math.max(1, Math.ceil(f.fileSize / control.chunkSize)),
          0
        );
      }

      const preset = preopenedWriters?.get(control.fileIndex);
      if (preset?.mode === 'fsa') {
        activeWriter = preset.writable;
        activeOpfs = null;
        activeFallbackChunks = null;
        lastStorageMode = 'disk-stream';
        stagingBatchSize =
          activeFile.fileSize > RECEIVER_LARGE_FILE_THRESHOLD
            ? RECEIVER_LARGE_WRITE_BYTES
            : RECEIVER_STANDARD_WRITE_BYTES;
        if (!stagingBuffer || stagingBuffer.byteLength !== stagingBatchSize) {
          bufferPool.length = 0;
          stagingBuffer = acquireStagingBuffer(stagingBatchSize);
        }
      } else {
        // Mobile / non-picker fallback: try disk-backed OPFS first to avoid RAM exhaustion
        const opfs = await openOpfsTempWriter(activeFile.fileName);
        if (opfs) {
          activeWriter = opfs.writable;
          activeOpfs = opfs;
          activeFallbackChunks = null;
          lastStorageMode = 'disk-stream';
          stagingBatchSize =
            activeFile.fileSize > RECEIVER_LARGE_FILE_THRESHOLD
              ? RECEIVER_LARGE_WRITE_BYTES
              : RECEIVER_STANDARD_WRITE_BYTES;
          if (!stagingBuffer || stagingBuffer.byteLength !== stagingBatchSize) {
            bufferPool.length = 0;
            stagingBuffer = acquireStagingBuffer(stagingBatchSize);
          }
        } else {
          activeWriter = null;
          activeOpfs = null;
          stagingBuffer = null;
          activeFallbackChunks = [];
          lastStorageMode = 'blob-fallback';
        }
      }
      return;
    }

    if (control.type === 'FILE_END') {
      if (!activeFile) return;

      if (activeWriter) {
        await flushStagingBuffer(activeWriter);
        await awaitAllDiskWrites();
      }

      const expectedHash = String(
        control.expectedHash || control.sha256Hash || activeFile.sha256Hash || ''
      ).toLowerCase();
      const expectedPackets = Number(
        control.totalPackets || activeFile.expectedPackets || activeFile.totalChunks || 0
      );
      const expectedBytes = Number(control.totalBytes || activeFile.fileSize || 0);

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

      // Capture final mode BEFORE clearing activeOpfs / activeWriter so OPFS reports 'disk-stream'
      const finalMode = activeOpfs || activeWriter ? 'disk-stream' : 'blob-fallback';
      lastStorageMode = finalMode;

      if (activeOpfs) {
        await activeWriter.close();
        const savedFile = await activeOpfs.fileHandle.getFile();
        triggerBlobDownload(savedFile, activeFile.fileName, activeFile.mimeType);
        const opfsToRemove = activeOpfs;
        activeOpfs = null;
        activeWriter = null;
        setTimeout(() => {
          cleanupOpfsEntry(opfsToRemove);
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

      emitProgress(
        activeFile.fileName,
        activeFile.fileIndex,
        finalMode,
        true
      );

      activeFile = null;
      activeWriter = null;
      activeOpfs = null;
      activeFallbackChunks = null;
      stagingOffset = 0;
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

      emitRxPerfSnapshot('COMPLETED', true).catch(() => {});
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

    const decryptResult = await workerClient.decryptBatch(packetBuffers);
    if (aborted) return;

    const { packets, stats: decryptStats } = decryptResult;
    rxPerf.decryptBatchCount += 1;
    rxPerf.decryptPacketCount += packets.length;
    if (decryptStats) {
      rxPerf.cryptoMs += decryptStats.cryptoMs || 0;
      rxPerf.cryptoBytes += decryptStats.cryptoBytes || 0;
    }

    for (let i = 0; i < packets.length; i += 1) {
      const plainView = new Uint8Array(packets[i].plainBuffer);

      if (activeWriter) {
        if (diskWriteError) {
          throw diskWriteError;
        }
        if (plainView.byteLength >= stagingBuffer.byteLength) {
          await flushStagingBuffer(activeWriter);
          await enqueueDiskWrite(activeWriter, plainView, plainView.byteLength, false);
        } else {
          if (stagingOffset + plainView.byteLength > stagingBuffer.byteLength) {
            await flushStagingBuffer(activeWriter);
          }
          stagingBuffer.set(plainView, stagingOffset);
          stagingOffset += plainView.byteLength;
        }
      } else if (activeFallbackChunks) {
        activeFallbackChunks.push(plainView);
      }

      bytesReceived += plainView.byteLength;
      chunksReceived += 1;
    }

    emitProgress(
      activeFile.fileName,
      activeFile.fileIndex,
      activeWriter ? 'disk-stream' : 'blob-fallback',
      false
    );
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

    // Flush immediately on control frames (FILE_END, PAUSE, ABORT, COMPLETE) or full 6-packet batch
    if (typeof rawData === 'string' || eventQueue.length >= WORK_BATCH_SIZE) {
      clearCoalesceTimer();
      if (!draining) {
        drainEventQueue();
      }
      return;
    }

    // Brief 4ms coalesce window lets arriving binary frames batch into parallel worker decryption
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
    abort: abortAllWriters,
  };
};
