import { Sha256Hasher, bufferToHex } from '../utils/crypto.js';

let senderAesKey = null;
let receiverAesKey = null;
let receiverHasher = null;
let receiverExpectedIndex = 0;
let receiverExpectedHash = '';

const importAesKey = async (rawBytes, usages) => {
  return self.crypto.subtle.importKey(
    'raw',
    rawBytes,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
};

const hashFileInWorker = async (id, file) => {
  const NATIVE_THRESHOLD = 32 * 1024 * 1024; // 32 MB

  if (file.size <= NATIVE_THRESHOLD) {
    const buffer = await file.arrayBuffer();
    const hashBuffer = await self.crypto.subtle.digest('SHA-256', buffer);
    self.postMessage({ id, type: 'HASH_PROGRESS', percent: 100 });
    self.postMessage({ id, type: 'HASH_DONE', sha256Hash: bufferToHex(hashBuffer) });
    return;
  }

  const SLICE_SIZE = 4 * 1024 * 1024; // 4 MB worker read slices
  const hasher = new Sha256Hasher();
  let offset = 0;
  let lastProgress = -1;

  while (offset < file.size) {
    const slice = file.slice(offset, offset + SLICE_SIZE);
    const buffer = await slice.arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    offset += buffer.byteLength;

    const pct = Math.min(100, Math.round((offset / file.size) * 100));
    if (pct !== lastProgress) {
      lastProgress = pct;
      self.postMessage({ id, type: 'HASH_PROGRESS', percent: pct });
    }
  }

  self.postMessage({ id, type: 'HASH_DONE', sha256Hash: hasher.digestHex() });
};

const encryptSliceInWorker = async ({ id, file, offset, length, packetIndex }) => {
  if (!senderAesKey) {
    throw new Error('Sender encryption key not initialized in worker');
  }

  const slice = file.slice(offset, offset + length);
  const plainBuffer = await slice.arrayBuffer();
  const plainByteLength = plainBuffer.byteLength;

  const iv = self.crypto.getRandomValues(new Uint8Array(12));
  const encryptedBuffer = await self.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    senderAesKey,
    plainBuffer
  );

  const combined = new Uint8Array(16 + encryptedBuffer.byteLength);
  new DataView(combined.buffer).setUint32(0, packetIndex >>> 0, false);
  combined.set(iv, 4);
  combined.set(new Uint8Array(encryptedBuffer), 16);

  const outBuffer = combined.buffer;
  self.postMessage(
    { id, type: 'ENCRYPT_DONE', packetIndex, plainByteLength, encryptedBuffer: outBuffer },
    [outBuffer]
  );
};

const decryptPacketInWorker = async ({ id, packetBuffer }) => {
  if (!receiverAesKey) {
    throw new Error('Receiver decryption key not initialized in worker');
  }
  if (!receiverHasher) {
    throw new Error('Receiver file integrity state is uninitialized');
  }

  const frame = new Uint8Array(packetBuffer);
  if (frame.byteLength <= 16) {
    throw new Error('Corrupted encrypted packet: missing frame header or payload');
  }

  const packetIndex = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, false);
  if (packetIndex !== receiverExpectedIndex) {
    throw new Error(
      `Packet ordering error: expected packet ${receiverExpectedIndex}, received ${packetIndex}`
    );
  }
  receiverExpectedIndex += 1;

  const iv = frame.subarray(4, 16);
  const ciphertext = frame.subarray(16);

  const plainBuffer = await self.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    receiverAesKey,
    ciphertext
  );

  receiverHasher.update(new Uint8Array(plainBuffer));

  self.postMessage(
    { id, type: 'DECRYPT_DONE', packetIndex, plainBuffer },
    [plainBuffer]
  );
};

self.onmessage = async (event) => {
  const { id, type, ...payload } = event.data || {};
  try {
    if (type === 'HASH_FILE') {
      await hashFileInWorker(id, payload.file);
      return;
    }

    if (type === 'INIT_SENDER') {
      senderAesKey = await importAesKey(payload.rawAesKeyBytes, ['encrypt']);
      self.postMessage({ id, type: 'ACK' });
      return;
    }

    if (type === 'ENCRYPT_SLICE') {
      await encryptSliceInWorker({ id, ...payload });
      return;
    }

    if (type === 'INIT_RECEIVER') {
      receiverAesKey = await importAesKey(payload.rawAesKeyBytes, ['decrypt']);
      receiverHasher = null;
      receiverExpectedIndex = 0;
      receiverExpectedHash = '';
      self.postMessage({ id, type: 'ACK' });
      return;
    }

    if (type === 'START_RECEIVER_FILE') {
      receiverHasher = new Sha256Hasher();
      receiverExpectedIndex = 0;
      receiverExpectedHash = String(payload.sha256Hash || '').toLowerCase();
      self.postMessage({ id, type: 'ACK' });
      return;
    }

    if (type === 'DECRYPT_PACKET') {
      await decryptPacketInWorker({ id, ...payload });
      return;
    }

    if (type === 'FINALIZE_RECEIVER_FILE') {
      if (!receiverHasher) {
        throw new Error('Receiver integrity state missing on file completion');
      }
      const computedHash = receiverHasher.digestHex().toLowerCase();
      const expectedHash = String(payload.sha256Hash || receiverExpectedHash || '').toLowerCase();
      const verified = computedHash === expectedHash;
      const packetCount = receiverExpectedIndex;

      receiverHasher = null;
      receiverExpectedIndex = 0;
      receiverExpectedHash = '';

      self.postMessage({
        id,
        type: 'FINALIZE_DONE',
        computedHash,
        expectedHash,
        verified,
        packetCount,
      });
      return;
    }

    if (type === 'RESET_STATE') {
      receiverHasher = null;
      receiverExpectedIndex = 0;
      receiverExpectedHash = '';
      self.postMessage({ id, type: 'ACK' });
    }
  } catch (err) {
    self.postMessage({
      id,
      type: 'ERROR',
      message: err?.message || 'Worker operation failed',
    });
  }
};
