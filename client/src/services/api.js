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
    if (error.response?.status === 401) {
      localStorage.removeItem('drift_drop_token');
      localStorage.removeItem('drift_drop_user');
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

const encryptPayloadObject = async (payload, forceRefresh = false) => {
  const publicKey = await fetchAndImportPublicKey(forceRefresh);
  const encoded = new TextEncoder().encode(JSON.stringify(payload));
  const encryptedBuffer = await window.crypto.subtle.encrypt(
    { name: 'RSA-OAEP' },
    publicKey,
    encoded
  );
  return arrayBufferToBase64(encryptedBuffer);
};

/**
 * Encrypts login/register credentials with the server's public key so plaintext
 * credentials never appear in browser DevTools Network payloads.
 * Automatically refreshes the public key once if the server restarted and rotated keys.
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
