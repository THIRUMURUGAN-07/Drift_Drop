let opfsReqCounter = 0;

export const estimateStorageAvailable = async () => {
  try {
    if (
      typeof navigator === 'undefined' ||
      !navigator.storage ||
      typeof navigator.storage.estimate !== 'function'
    ) {
      return null;
    }
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    if (!Number.isFinite(quota) || quota <= 0) return null;
    return {
      usage,
      quota,
      available: Math.max(0, quota - usage),
    };
  } catch {
    return null;
  }
};

export const requestPersistentStorage = async () => {
  try {
    if (navigator?.storage && typeof navigator.storage.persist === 'function') {
      return await navigator.storage.persist();
    }
  } catch {
    // Best-effort only
  }
  return false;
};

export class OpfsWorkerClient {
  constructor() {
    this.worker = new Worker(new URL('../workers/opfsWorker.js', import.meta.url), {
      type: 'module',
    });
    this.pending = new Map();
    this.tempKey = '';
    this.mode = '';

    this.worker.onmessage = (event) => {
      const { id, type, ...rest } = event.data || {};
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (type === 'ERROR') {
        entry.reject(new Error(rest.message || 'Local storage operation failed'));
      } else {
        entry.resolve({ type, ...rest });
      }
    };

    this.worker.onerror = (err) => {
      const error = new Error(err?.message || 'Storage worker encountered an error');
      for (const entry of this.pending.values()) {
        entry.reject(error);
      }
      this.pending.clear();
    };

    this.worker.onmessageerror = () => {
      const error = new Error('Storage worker serialization error');
      for (const entry of this.pending.values()) {
        entry.reject(error);
      }
      this.pending.clear();
    };
  }

  _call(payload, transfer = []) {
    const id = ++opfsReqCounter;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...payload }, transfer);
    });
  }

  async open(fileName) {
    const res = await this._call({ type: 'OPEN', fileName });
    if (res.type === 'UNAVAILABLE') {
      return false;
    }
    this.tempKey = res.tempKey || '';
    this.mode = res.mode || 'sync';
    return true;
  }

  write(buffer, byteLength) {
    return this._call({ type: 'WRITE', buffer, byteLength }, [buffer]);
  }

  async finalizeAndGetFile() {
    const res = await this._call({ type: 'FINALIZE' });
    const key = res.tempKey || this.tempKey;
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(key);
    const file = await handle.getFile();
    return { file, tempKey: key };
  }

  deleteKey(key) {
    return this._call({ type: 'DELETE_KEY', tempKey: key }).catch(() => {});
  }

  abort() {
    return this._call({ type: 'ABORT' }).catch(() => {});
  }

  terminate() {
    for (const entry of this.pending.values()) {
      entry.reject(new Error('Storage worker terminated'));
    }
    this.pending.clear();
    this.worker.terminate();
  }
}

export const cleanupOrphanOpfsFiles = async () => {
  if (typeof Worker === 'undefined' || !navigator?.storage?.getDirectory) return;
  let client = null;
  try {
    client = new OpfsWorkerClient();
    await client._call({ type: 'CLEANUP_ORPHANS' });
  } catch {
    // Non-fatal cleanup
  } finally {
    client?.terminate();
  }
};
