const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (value, bits) => (value >>> bits) | (value << (32 - bits));

/**
 * Incremental SHA-256 hasher so multi-gigabyte files can be hashed chunk-by-chunk
 * without loading the entire file into browser memory.
 */
export class Sha256Hasher {
  constructor() {
    this.state = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this.buffer = new Uint8Array(64);
    this.bufferLength = 0;
    this.totalBytes = 0;
    this.w = new Uint32Array(64);
  }

  _compress(block, offset) {
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      const idx = offset + i * 4;
      w[i] =
        (block[idx] << 24) |
        (block[idx + 1] << 16) |
        (block[idx + 2] << 8) |
        block[idx + 3];
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = this.state;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.state[0] = (this.state[0] + a) >>> 0;
    this.state[1] = (this.state[1] + b) >>> 0;
    this.state[2] = (this.state[2] + c) >>> 0;
    this.state[3] = (this.state[3] + d) >>> 0;
    this.state[4] = (this.state[4] + e) >>> 0;
    this.state[5] = (this.state[5] + f) >>> 0;
    this.state[6] = (this.state[6] + g) >>> 0;
    this.state[7] = (this.state[7] + h) >>> 0;
  }

  update(chunk) {
    const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    let offset = 0;
    this.totalBytes += data.length;

    if (this.bufferLength > 0) {
      const needed = 64 - this.bufferLength;
      if (data.length < needed) {
        this.buffer.set(data, this.bufferLength);
        this.bufferLength += data.length;
        return;
      }
      this.buffer.set(data.subarray(0, needed), this.bufferLength);
      this._compress(this.buffer, 0);
      this.bufferLength = 0;
      offset = needed;
    }

    while (offset + 64 <= data.length) {
      this._compress(data, offset);
      offset += 64;
    }

    if (offset < data.length) {
      this.buffer.set(data.subarray(offset), 0);
      this.bufferLength = data.length - offset;
    }
  }

  digestHex() {
    const totalBits = this.totalBytes * 8;
    const padLen = this.bufferLength < 56 ? 56 - this.bufferLength : 120 - this.bufferLength;
    const padding = new Uint8Array(padLen + 8);
    padding[0] = 0x80;

    // Write 64-bit big-endian bit length
    const view = new DataView(padding.buffer);
    const highBits = Math.floor(totalBits / 0x100000000);
    const lowBits = totalBits >>> 0;
    view.setUint32(padLen, highBits, false);
    view.setUint32(padLen + 4, lowBits, false);

    this.update(padding);

    return Array.from(this.state)
      .map((word) => word.toString(16).padStart(8, '0'))
      .join('');
  }
}

export const bufferToHex = (arrayBuffer) => {
  return Array.from(new Uint8Array(arrayBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
};

/**
 * Computes the SHA-256 hex digest of a File.
 * Uses native Web Crypto for smaller files and streams 2 MB slices for huge files.
 */
export const computeFileSha256 = async (file, onProgress) => {
  const NATIVE_THRESHOLD = 32 * 1024 * 1024; // 32 MB

  if (file.size <= NATIVE_THRESHOLD) {
    const buffer = await file.arrayBuffer();
    const hashBuffer = await window.crypto.subtle.digest('SHA-256', buffer);
    if (onProgress) onProgress(100);
    return bufferToHex(hashBuffer);
  }

  const SLICE_SIZE = 2 * 1024 * 1024; // 2 MB
  const hasher = new Sha256Hasher();
  let offset = 0;
  let iterations = 0;

  while (offset < file.size) {
    const slice = file.slice(offset, offset + SLICE_SIZE);
    const buffer = await slice.arrayBuffer();
    hasher.update(new Uint8Array(buffer));
    offset += buffer.byteLength;
    iterations += 1;

    if (onProgress) {
      onProgress(Math.min(100, Math.round((offset / file.size) * 100)));
    }

    // Yield periodically so the browser UI remains responsive while hashing GBs
    if (iterations % 4 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  return hasher.digestHex();
};

export const generateEncryptionKey = async () => {
  return window.crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
};

export const exportKeyToBase64Url = async (key) => {
  const rawKey = await window.crypto.subtle.exportKey('raw', key);
  const bytes = new Uint8Array(rawKey);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export const importKeyFromBase64Url = async (base64Url) => {
  const padded = base64Url.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (padded.length % 4)) % 4;
  const base64 = padded + '='.repeat(padLength);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }

  return window.crypto.subtle.importKey(
    'raw',
    bytes,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
};

export const exportAesKeyRawBytes = async (key) => {
  return window.crypto.subtle.exportKey('raw', key);
};

export const generateEcdhKeyPair = async () => {
  return window.crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits']
  );
};

export const exportEcdhPublicKeySpki = async (publicKey) => {
  const spki = await window.crypto.subtle.exportKey('spki', publicKey);
  const bytes = new Uint8Array(spki);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
};

export const importEcdhPublicKeySpki = async (spkiBase64) => {
  const binary = atob(spkiBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return window.crypto.subtle.importKey(
    'spki',
    bytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
};

/**
 * Derives a matching 256-bit room encryption key and a 4-digit visual verification code
 * locally on both browsers from ephemeral ECDH public keys (zero server key exposure).
 */
export const deriveRoomAesKeyFromEcdh = async ({
  privateKey,
  peerPublicKey,
  localSpkiBase64,
  peerSpkiBase64,
  sessionId,
}) => {
  const sharedBits = await window.crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    256
  );

  const sessionBytes = new TextEncoder().encode(String(sessionId || ''));
  const combinedInput = new Uint8Array(sharedBits.byteLength + sessionBytes.length);
  combinedInput.set(new Uint8Array(sharedBits), 0);
  combinedInput.set(sessionBytes, sharedBits.byteLength);

  const derivedRawHash = await window.crypto.subtle.digest('SHA-256', combinedInput);
  const aesKey = await window.crypto.subtle.importKey(
    'raw',
    derivedRawHash,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );

  // Order both SPKIs lexicographically so Host and Guest compute the exact same 4-digit safety code
  const ordered = [localSpkiBase64, peerSpkiBase64].sort();
  const codeInput = new TextEncoder().encode(`${ordered[0]}:${ordered[1]}:${sessionId || ''}`);
  const codeHash = await window.crypto.subtle.digest('SHA-256', codeInput);
  const codeView = new DataView(codeHash);
  const fourDigits = String(codeView.getUint32(0, false) % 10000).padStart(4, '0');

  return { aesKey, verificationCode: fourDigits };
};

/**
 * Encrypts a binary chunk with AES-256-GCM using a fresh 12-byte random IV and
 * prepends a 4-byte Big-Endian packetIndex header:
 * [ 4-byte Uint32 packetIndex | 12-byte IV | ciphertext + 16-byte GCM auth tag ]
 */
export const encryptChunk = async (key, plainBuffer, packetIndex = 0) => {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encryptedBuffer = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    plainBuffer
  );

  const combined = new Uint8Array(16 + encryptedBuffer.byteLength);
  new DataView(combined.buffer).setUint32(0, packetIndex >>> 0, false);
  combined.set(iv, 4);
  combined.set(new Uint8Array(encryptedBuffer), 16);
  return combined.buffer;
};

/**
 * Decrypts a binary frame formatted as:
 * [ 4-byte Uint32 packetIndex | 12-byte IV | ciphertext + auth tag ]
 */
export const decryptChunk = async (key, encryptedBuffer) => {
  const frame =
    encryptedBuffer instanceof Uint8Array
      ? encryptedBuffer
      : new Uint8Array(encryptedBuffer);

  if (frame.byteLength <= 16) {
    throw new Error('Corrupted encrypted packet: missing frame header or payload');
  }

  const packetIndex = new DataView(frame.buffer, frame.byteOffset, 4).getUint32(0, false);
  const iv = frame.subarray(4, 16);
  const ciphertext = frame.subarray(16);

  const plainBuffer = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    key,
    ciphertext
  );

  return { packetIndex, plainBuffer };
};

export const parseShareLink = (rawInput) => {
  const trimmed = (rawInput || '').trim();
  if (!trimmed) {
    return null;
  }

  try {
    const url = trimmed.startsWith('http')
      ? new URL(trimmed)
      : new URL(trimmed, window.location.origin);

    const match = url.pathname.match(/\/receive\/([0-9a-fA-F-]{36})/);
    const sessionId = match ? match[1] : null;

    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    const key = hashParams.get('key');
    const token = hashParams.get('token');

    if (!sessionId) {
      return null;
    }

    return { sessionId, key, token };
  } catch {
    return null;
  }
};
