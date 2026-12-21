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
