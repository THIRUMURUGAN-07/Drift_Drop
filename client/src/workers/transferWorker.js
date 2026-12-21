import { createSHA256 } from 'hash-wasm';

const BULK_READ_TARGET_BYTES = 16 * 1024 * 1024; // 16 MB double-buffered disk reads

let senderAesKey = null;
let senderState = null;

let receiverAesKey = null;
let receiverHasher = null;
let receiverExpectedIndex = 0;
let receiverReceivedBytes = 0;
let receiverExpectedHash = '';
let receiverExpectedBytes = null;
let receiverExpectedPackets = null;

const importAesKey = async (rawBytes, usages) => {
  return self.crypto.subtle.importKey(
    'raw',
    rawBytes,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
};

const clearSenderState = () => {
  senderState = null;
};

const buildPacketIv = (ivBase, packetIndex) => {
  const iv = new Uint8Array(12);
  iv.set(ivBase, 0);
  new DataView(iv.buffer).setUint32(8, packetIndex >>> 0, false);
  return iv;
};

const initWasmHasher = async () => {
  try {
    const hasher = await createSHA256();
    hasher.init();
    return hasher;
  } catch {
    throw new Error('Unable to initialize integrity verifier in this browser');
  }
};

const hashFileInWorker = async (id, file) => {
  const hasher = await initWasmHasher();

  let offset = 0;
  let lastProgress = -1;

  while (offset < file.size) {
    const slice = file.slice(offset, offset + BULK_READ_TARGET_BYTES);
    const buffer = await slice.arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    offset += buffer.byteLength;

    const pct = file.size > 0 ? Math.min(100, Math.round((offset / file.size) * 100)) : 100;
    if (pct !== lastProgress) {
      lastProgress = pct;
      self.postMessage({ id, type: 'HASH_PROGRESS', percent: pct });
    }
  }

  self.postMessage({ id, type: 'HASH_DONE', sha256Hash: hasher.digest('hex') });
};

const startSenderFileInWorker = async ({
  id,
  file,
  chunkSize,
  resumeFromPacket = 0,
  existingIvBase = null,
}) => {
  if (!senderAesKey) {
    throw new Error('Sender encryption key not initialized in worker');
  }
  if (!file || file.size <= 0) {
    throw new Error('Empty (0 B) files cannot be transferred');
  }

  const hasher = await initWasmHasher();

  const ivBase =
    Array.isArray(existingIvBase) && existingIvBase.length === 8
      ? new Uint8Array(existingIvBase)
      : self.crypto.getRandomValues(new Uint8Array(8));

  const alignedBlockBytes = Math.max(
    chunkSize,
    Math.floor(BULK_READ_TARGET_BYTES / chunkSize) * chunkSize
  );
  const totalPackets = Math.max(1, Math.ceil(file.size / chunkSize));

  let startPacket = Math.max(0, Math.min(Number(resumeFromPacket) || 0, totalPackets));
  let startOffset = Math.min(file.size, startPacket * chunkSize);

  // When resuming mid-file, fast-hash the already-delivered prefix sequentially without re-sending it
  if (startOffset > 0) {
    let prefixOffset = 0;
    while (prefixOffset < startOffset) {
      const end = Math.min(startOffset, prefixOffset + alignedBlockBytes);
      const buf = await file.slice(prefixOffset, end).arrayBuffer();
      hasher.update(new Uint8Array(buf));
      prefixOffset = end;
    }
  }

  const firstEnd = Math.min(file.size, startOffset + alignedBlockBytes);
  const prefetchPromise =
    startOffset < file.size ? file.slice(startOffset, firstEnd).arrayBuffer() : null;

  senderState = {
    file,
    chunkSize,
    alignedBlockBytes,
    totalPackets,
    ivBase,
    hasher,
    nextOffset: startOffset,
    nextPacketIndex: startPacket,
    currentBlock: null,
    currentBlockStart: 0,
    currentBlockEnd: 0,
    prefetchStart: startOffset,
    prefetchEnd: firstEnd,
    prefetchPromise,
  };

  self.postMessage({
    id,
    type: 'SENDER_FILE_STARTED',
    ivBase: Array.from(ivBase),
    totalPackets,
    resumedFromPacket: startPacket,
  });
};

const ensureSenderBlockForOffset = async (offset) => {
  const st = senderState;
  if (
    st.currentBlock &&
    offset >= st.currentBlockStart &&
    offset < st.currentBlockEnd
  ) {
    return;
  }

  if (st.prefetchPromise && offset >= st.prefetchStart && offset < st.prefetchEnd) {
    st.currentBlock = await st.prefetchPromise;
    st.currentBlockStart = st.prefetchStart;
    st.currentBlockEnd = st.prefetchEnd;
  } else {
    const blockEnd = Math.min(st.file.size, offset + st.alignedBlockBytes);
    st.currentBlock = await st.file.slice(offset, blockEnd).arrayBuffer();
    st.currentBlockStart = offset;
    st.currentBlockEnd = blockEnd;
  }

  const nextStart = st.currentBlockEnd;
  if (nextStart < st.file.size) {
    const nextEnd = Math.min(st.file.size, nextStart + st.alignedBlockBytes);
    st.prefetchStart = nextStart;
    st.prefetchEnd = nextEnd;
    st.prefetchPromise = st.file.slice(nextStart, nextEnd).arrayBuffer();
  } else {
    st.prefetchPromise = null;
  }
};

const encryptBatchInWorker = async ({ id, count = 6 }) => {
  const st = senderState;
  if (!st || !senderAesKey) {
    throw new Error('Sender file pipeline is not initialized');
  }

  if (st.nextOffset >= st.file.size) {
    const expectedHash = st.hasher.digest('hex').toLowerCase();
    clearSenderState();
    self.postMessage({
      id,
      type: 'ENCRYPT_BATCH_DONE',
      packets: [],
      done: true,
      expectedHash,
    });
    return;
  }

  await ensureSenderBlockForOffset(st.nextOffset);

  const items = [];
  const batchCap = Math.max(1, Math.min(8, Number(count) || 6));

  while (
    items.length < batchCap &&
    st.nextOffset < st.file.size &&
    st.nextOffset < st.currentBlockEnd
  ) {
    const offset = st.nextOffset;
    const length = Math.min(st.chunkSize, st.file.size - offset, st.currentBlockEnd - offset);
    const localStart = offset - st.currentBlockStart;
    const plainView = new Uint8Array(st.currentBlock, localStart, length);

    st.hasher.update(plainView);

    const packetIndex = st.nextPacketIndex;
    const iv = buildPacketIv(st.ivBase, packetIndex);

    items.push({
      packetIndex,
      plainByteLength: length,
      iv,
      plainView,
    });

    st.nextOffset += length;
    st.nextPacketIndex += 1;
  }

  const cipherBuffers = await Promise.all(
    items.map((item) =>
      self.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: item.iv },
        senderAesKey,
        item.plainView
      )
    )
  );

  const packets = [];
  const transferList = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const cipherBuf = cipherBuffers[i];
    const combined = new Uint8Array(16 + cipherBuf.byteLength);
    new DataView(combined.buffer).setUint32(0, item.packetIndex >>> 0, false);
    combined.set(item.iv, 4);
    combined.set(new Uint8Array(cipherBuf), 16);

    const outBuf = combined.buffer;
    packets.push({
      packetIndex: item.packetIndex,
      plainByteLength: item.plainByteLength,
      encryptedBuffer: outBuf,
    });
    transferList.push(outBuf);
  }

  const done = st.nextOffset >= st.file.size;
  let expectedHash = null;
  if (done) {
    expectedHash = st.hasher.digest('hex').toLowerCase();
    clearSenderState();
  }

  self.postMessage(
    {
      id,
      type: 'ENCRYPT_BATCH_DONE',
      packets,
      done,
      expectedHash,
    },
    transferList
  );
};

const decryptBatchInWorker = async ({ id, packetBuffers }) => {
  if (!receiverAesKey) {
    throw new Error('Receiver decryption key not initialized in worker');
  }
  if (!receiverHasher) {
    throw new Error('Receiver file integrity state is uninitialized');
  }

  const items = [];
  for (let i = 0; i < packetBuffers.length; i += 1) {
    const frame = new Uint8Array(packetBuffers[i]);
    if (frame.byteLength <= 16) {
      throw new Error('Corrupted encrypted packet: missing frame header or payload');
    }

    const packetIndex = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, false);
    if (
      packetIndex !== receiverExpectedIndex ||
      (receiverExpectedPackets !== null && packetIndex >= receiverExpectedPackets)
    ) {
      throw new Error(
        `Packet ordering error: expected packet ${receiverExpectedIndex}, received ${packetIndex}`
      );
    }
    receiverExpectedIndex += 1;

    items.push({
      packetIndex,
      iv: frame.subarray(4, 16),
      ciphertext: frame.subarray(16),
    });
  }

  const plainBuffers = await Promise.all(
    items.map((item) =>
      self.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: item.iv },
        receiverAesKey,
        item.ciphertext
      )
    )
  );

  const packets = [];
  const transferList = [];

  for (let i = 0; i < items.length; i += 1) {
    const plainBuf = plainBuffers[i];
    receiverHasher.update(new Uint8Array(plainBuf));
    receiverReceivedBytes += plainBuf.byteLength;
    packets.push({
      packetIndex: items[i].packetIndex,
      plainBuffer: plainBuf,
    });
    transferList.push(plainBuf);
  }

  self.postMessage(
    {
      id,
      type: 'DECRYPT_BATCH_DONE',
      packets,
      receivedPackets: receiverExpectedIndex,
      receivedBytes: receiverReceivedBytes,
    },
    transferList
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
      clearSenderState();
      senderAesKey = await importAesKey(payload.rawAesKeyBytes, ['encrypt']);
      self.postMessage({ id, type: 'ACK' });
      return;
    }

    if (type === 'START_SENDER_FILE') {
      await startSenderFileInWorker({ id, ...payload });
      return;
    }

    if (type === 'ENCRYPT_BATCH') {
      await encryptBatchInWorker({ id, ...payload });
      return;
    }

    if (type === 'INIT_RECEIVER') {
      receiverAesKey = await importAesKey(payload.rawAesKeyBytes, ['decrypt']);
      receiverHasher = null;
      receiverExpectedIndex = 0;
      receiverReceivedBytes = 0;
      receiverExpectedHash = '';
      receiverExpectedBytes = null;
      receiverExpectedPackets = null;
      self.postMessage({ id, type: 'ACK' });
      return;
    }

    if (type === 'START_RECEIVER_FILE') {
      receiverHasher = await initWasmHasher();
      receiverExpectedIndex = 0;
      receiverReceivedBytes = 0;
      receiverExpectedHash = String(payload.sha256Hash || '').toLowerCase();
      receiverExpectedBytes =
        Number.isFinite(payload.expectedBytes) ? Number(payload.expectedBytes) : null;
      receiverExpectedPackets =
        Number.isFinite(payload.expectedPackets) ? Number(payload.expectedPackets) : null;
      self.postMessage({ id, type: 'ACK' });
      return;
    }

    if (type === 'DECRYPT_BATCH') {
      await decryptBatchInWorker({ id, ...payload });
      return;
    }

    if (type === 'DECRYPT_PACKET') {
      await decryptBatchInWorker({ id, packetBuffers: [payload.packetBuffer] });
      return;
    }

    if (type === 'FINALIZE_RECEIVER_FILE') {
      if (!receiverHasher) {
        throw new Error('Receiver integrity state missing on file completion');
      }
      const computedHash = receiverHasher.digest('hex').toLowerCase();
      const expectedHash = String(
        payload.expectedHash || payload.sha256Hash || receiverExpectedHash || ''
      ).toLowerCase();
      const expectedPackets = Number.isFinite(payload.expectedPackets)
        ? Number(payload.expectedPackets)
        : receiverExpectedPackets;
      const expectedBytes = Number.isFinite(payload.expectedBytes)
        ? Number(payload.expectedBytes)
        : receiverExpectedBytes;

      const packetCount = receiverExpectedIndex;
      const receivedBytes = receiverReceivedBytes;

      const packetMatch = expectedPackets === null || packetCount === expectedPackets;
      const byteMatch = expectedBytes === null || receivedBytes === expectedBytes;
      const hashMatch = Boolean(expectedHash) && computedHash === expectedHash;
      const verified = packetMatch && byteMatch && hashMatch;

      receiverHasher = null;
      receiverExpectedIndex = 0;
      receiverReceivedBytes = 0;
      receiverExpectedHash = '';
      receiverExpectedBytes = null;
      receiverExpectedPackets = null;

      self.postMessage({
        id,
        type: 'FINALIZE_DONE',
        computedHash,
        expectedHash,
        verified,
        packetMatch,
        byteMatch,
        hashMatch,
        packetCount,
        receivedBytes,
      });
      return;
    }

    if (type === 'RESET_STATE') {
      clearSenderState();
      receiverHasher = null;
      receiverExpectedIndex = 0;
      receiverReceivedBytes = 0;
      receiverExpectedHash = '';
      receiverExpectedBytes = null;
      receiverExpectedPackets = null;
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
