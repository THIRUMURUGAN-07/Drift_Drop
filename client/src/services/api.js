import axios from 'axios';

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || '/api',
  headers: {
    'Content-Type': 'application/json',
  },
});

api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('drift_drop_token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const reqUrl = error.config?.url || '';
    const isAuthCredentialSubmit =
      reqUrl.includes('/auth/login') ||
      reqUrl.includes('/auth/register') ||
      reqUrl.includes('/auth/verify-email') ||
      reqUrl.includes('/auth/resend-verification');

    if (error.response?.status === 401 && !isAuthCredentialSubmit) {
      localStorage.removeItem('drift_drop_token');
      localStorage.removeItem('drift_drop_user');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('driftdrop:auth-expired'));
      }
    }
    return Promise.reject(error);
  }
);

let cachedPublicKeyPromise = null;

const base64ToUint8Array = (base64) => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const arrayBufferToBase64 = (buffer) => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
};

const fetchAndImportPublicKey = async (forceRefresh = false) => {
  if (!forceRefresh && cachedPublicKeyPromise) {
    return cachedPublicKeyPromise;
  }

  cachedPublicKeyPromise = (async () => {
    const { data } = await api.get('/auth/public-key');
    const spkiBytes = base64ToUint8Array(data.publicKeySpki);
    return window.crypto.subtle.importKey(
      'spki',
      spkiBytes,
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt']
    );
  })();

  try {
    return await cachedPublicKeyPromise;
  } catch (err) {
    cachedPublicKeyPromise = null;
    throw err;
  }
};

/**
 * Hybrid RSA-OAEP + AES-256-GCM envelope so arbitrarily long credentials encrypt cleanly:
 * [ 256-byte RSA-OAEP(32-byte AES key) | 12-byte IV | AES-GCM ciphertext + 16-byte tag ]
 */
const encryptPayloadObject = async (payload, forceRefresh = false) => {
  const publicKey = await fetchAndImportPublicKey(forceRefresh);
  const encodedPayload = new TextEncoder().encode(JSON.stringify(payload));

  const rawAesKey = window.crypto.getRandomValues(new Uint8Array(32));
  const aesKey = await window.crypto.subtle.importKey(
    'raw',
    rawAesKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );

  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encryptedBody = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    aesKey,
    encodedPayload
  );

  const wrappedKey = await window.crypto.subtle.encrypt(
    { name: 'RSA-OAEP' },
    publicKey,
    rawAesKey
  );

  const wrappedBytes = new Uint8Array(wrappedKey);
  const cipherBytes = new Uint8Array(encryptedBody);
  const envelope = new Uint8Array(wrappedBytes.length + iv.length + cipherBytes.length);
  envelope.set(wrappedBytes, 0);
  envelope.set(iv, wrappedBytes.length);
  envelope.set(cipherBytes, wrappedBytes.length + iv.length);

  return arrayBufferToBase64(envelope.buffer);
};

/**
 * Encrypts login/register credentials before sending so plaintext credentials never
 * appear in browser DevTools Network payloads. Auto-refreshes key once on rotation.
 */
export const postEncryptedAuth = async (endpoint, payload) => {
  const encryptedPayload = await encryptPayloadObject(payload, false);

  try {
    return await api.post(endpoint, { encryptedPayload });
  } catch (error) {
    const status = error.response?.status;
    const code = error.response?.data?.code;
    if (status === 400 && code === 'KEY_ROTATED_OR_INVALID') {
      const refreshedPayload = await encryptPayloadObject(payload, true);
      return api.post(endpoint, { encryptedPayload: refreshedPayload });
    }
    throw error;
  }
};

export default api;
