import { exportAesKeyRawBytes } from './crypto.js';

let reqCounter = 0;

export class TransferWorkerClient {
  constructor() {
    this.worker = new Worker(new URL('../workers/transferWorker.js', import.meta.url), {
      type: 'module',
    });
    this.pending = new Map();

    this.worker.onmessage = (event) => {
      const { id, type, ...rest } = event.data || {};
      const entry = this.pending.get(id);
      if (!entry) return;

      if (type === 'HASH_PROGRESS') {
        entry.onProgress?.(rest.percent);
        return;
      }

      this.pending.delete(id);
      if (type === 'ERROR') {
        entry.reject(new Error(rest.message || 'Worker task failed'));
      } else {
        entry.resolve({ type, ...rest });
      }
    };

    this.worker.onerror = (err) => {
      const error = new Error(err?.message || 'Transfer worker encountered an error');
      for (const entry of this.pending.values()) {
        entry.reject(error);
      }
      this.pending.clear();
    };

    this.worker.onmessageerror = () => {
      const error = new Error('Transfer worker message serialization failed');
      for (const entry of this.pending.values()) {
        entry.reject(error);
      }
      this.pending.clear();
    };
  }

  _call(payload, transfer = [], onProgress = null) {
    const id = ++reqCounter;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ id, ...payload }, transfer);
    });
  }

  async hashFile(file, onProgress) {
    const res = await this._call({ type: 'HASH_FILE', file }, [], onProgress);
    return res.sha256Hash;
  }

  async initSender(aesKey) {
    const rawAesKeyBytes = await exportAesKeyRawBytes(aesKey);
    return this._call({ type: 'INIT_SENDER', rawAesKeyBytes }, [rawAesKeyBytes]);
  }

  startSenderFile({ file, chunkSize, resumeFromPacket = 0, existingIvBase = null }) {
    return this._call({
      type: 'START_SENDER_FILE',
      file,
      chunkSize,
      resumeFromPacket,
      existingIvBase,
    });
  }

  encryptBatch(count = 6) {
    return this._call({ type: 'ENCRYPT_BATCH', count });
  }

  async initReceiver(aesKey) {
    const rawAesKeyBytes = await exportAesKeyRawBytes(aesKey);
    return this._call({ type: 'INIT_RECEIVER', rawAesKeyBytes }, [rawAesKeyBytes]);
  }

  startReceiverFile({ sha256Hash = '', expectedBytes = null, expectedPackets = null } = {}) {
    return this._call({
      type: 'START_RECEIVER_FILE',
      sha256Hash,
      expectedBytes,
      expectedPackets,
    });
  }

  decryptBatch(packetBuffers) {
    return this._call({ type: 'DECRYPT_BATCH', packetBuffers }, packetBuffers);
  }

  finalizeReceiverFile({ expectedHash = '', expectedBytes = null, expectedPackets = null } = {}) {
    return this._call({
      type: 'FINALIZE_RECEIVER_FILE',
      expectedHash,
      expectedBytes,
      expectedPackets,
    });
  }

  resetState() {
    return this._call({ type: 'RESET_STATE' }).catch(() => {});
  }

  terminate() {
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Transfer worker terminated'));
    }
    this.pending.clear();
    this.worker.terminate();
  }
}

let sharedHashingWorker = null;

export const hashFileWithWorker = async (file, onProgress) => {
  if (typeof Worker === 'undefined') {
    const { computeFileSha256 } = await import('./crypto.js');
    return computeFileSha256(file, onProgress);
  }
  if (!sharedHashingWorker) {
    sharedHashingWorker = new TransferWorkerClient();
  }
  return sharedHashingWorker.hashFile(file, onProgress);
};
