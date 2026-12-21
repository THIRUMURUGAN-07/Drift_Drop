const TEMP_PREFIX = 'dd_tmp_';

let activeRoot = null;
let activeTempKey = '';
let activeAccessHandle = null;
let activeWritable = null;
let writeOffset = 0;

const closeCurrentHandles = async () => {
  if (activeAccessHandle) {
    try {
      activeAccessHandle.flush();
      activeAccessHandle.close();
    } catch {
      // Ignore close error on teardown
    }
    activeAccessHandle = null;
  }
  if (activeWritable) {
    try {
      await activeWritable.close();
    } catch {
      // Ignore close error on teardown
    }
    activeWritable = null;
  }
};

const removeTempFile = async (root, key) => {
  if (!root || !key) return;
  try {
    await root.removeEntry(key);
  } catch {
    // Ignore if already removed
  }
};

const cleanupOrphans = async () => {
  if (!self.navigator?.storage?.getDirectory) return 0;
  const root = await self.navigator.storage.getDirectory();
  let removed = 0;
  if (typeof root.entries === 'function') {
    for await (const [name] of root.entries()) {
      if (name.startsWith(TEMP_PREFIX)) {
        await removeTempFile(root, name);
        removed += 1;
      }
    }
  }
  return removed;
};

self.onmessage = async (event) => {
  const { id, type, ...payload } = event.data || {};
  try {
    if (type === 'CLEANUP_ORPHANS') {
      const removed = await cleanupOrphans();
      self.postMessage({ id, type: 'ACK', removed });
      return;
    }

    if (type === 'OPEN') {
      await closeCurrentHandles();
      if (!self.navigator?.storage?.getDirectory) {
        self.postMessage({ id, type: 'UNAVAILABLE' });
        return;
      }

      const root = await self.navigator.storage.getDirectory();
      const safeName = String(payload.fileName || 'file')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 80);
      const tempKey = `${TEMP_PREFIX}${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safeName}`;
      const fileHandle = await root.getFileHandle(tempKey, { create: true });

      activeRoot = root;
      activeTempKey = tempKey;
      writeOffset = 0;

      if (typeof fileHandle.createSyncAccessHandle === 'function') {
        try {
          activeAccessHandle = await fileHandle.createSyncAccessHandle();
          activeAccessHandle.truncate(0);
          self.postMessage({ id, type: 'OPENED', mode: 'sync', tempKey });
          return;
        } catch {
          activeAccessHandle = null;
        }
      }

      if (typeof fileHandle.createWritable === 'function') {
        activeWritable = await fileHandle.createWritable();
        self.postMessage({ id, type: 'OPENED', mode: 'writable', tempKey });
        return;
      }

      await removeTempFile(root, tempKey);
      activeRoot = null;
      activeTempKey = '';
      self.postMessage({ id, type: 'UNAVAILABLE' });
      return;
    }

    if (type === 'WRITE') {
      const chunk = new Uint8Array(payload.buffer, 0, payload.byteLength);
      if (activeAccessHandle) {
        const written = activeAccessHandle.write(chunk, { at: writeOffset });
        writeOffset += written;
        self.postMessage({ id, type: 'WRITTEN', written, totalBytes: writeOffset });
        return;
      }
      if (activeWritable) {
        await activeWritable.write(chunk);
        writeOffset += chunk.byteLength;
        self.postMessage({ id, type: 'WRITTEN', written: chunk.byteLength, totalBytes: writeOffset });
        return;
      }
      throw new Error('No open OPFS storage handle');
    }

    if (type === 'FINALIZE') {
      const tempKey = activeTempKey;
      if (activeAccessHandle) {
        activeAccessHandle.flush();
        activeAccessHandle.close();
        activeAccessHandle = null;
      } else if (activeWritable) {
        await activeWritable.close();
        activeWritable = null;
      }
      activeRoot = null;
      activeTempKey = '';
      self.postMessage({ id, type: 'FINALIZED', tempKey, totalBytes: writeOffset });
      return;
    }

    if (type === 'DELETE_KEY') {
      if (self.navigator?.storage?.getDirectory && payload.tempKey) {
        const root = await self.navigator.storage.getDirectory();
        await removeTempFile(root, payload.tempKey);
      }
      self.postMessage({ id, type: 'ACK' });
      return;
    }

    if (type === 'ABORT') {
      const root = activeRoot;
      const key = activeTempKey;
      await closeCurrentHandles();
      await removeTempFile(root, key);
      activeRoot = null;
      activeTempKey = '';
      writeOffset = 0;
      self.postMessage({ id, type: 'ACK' });
    }
  } catch (err) {
    self.postMessage({
      id,
      type: 'ERROR',
      message: err?.message || 'Storage worker failed',
    });
  }
};
