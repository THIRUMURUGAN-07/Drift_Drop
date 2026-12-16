import crypto from 'crypto';

// Generate an ephemeral 2048-bit RSA-OAEP (SHA-256) keypair in memory on startup
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: {
    type: 'spki',
    format: 'der',
  },
  privateKeyEncoding: {
    type: 'pkcs8',
    format: 'pem',
  },
});

const publicKeySpkiBase64 = Buffer.from(publicKey).toString('base64');

export const getPublicKeySpkiBase64 = () => publicKeySpkiBase64;

export const decryptAuthPayload = (encryptedBase64) => {
  if (typeof encryptedBase64 !== 'string' || !encryptedBase64.trim()) {
    throw new Error('Encrypted payload must be a non-empty Base64 string');
  }

  const ciphertext = Buffer.from(encryptedBase64, 'base64');
  if (ciphertext.length === 0) {
    throw new Error('Encrypted payload is empty');
  }

  const plaintextBuffer = crypto.privateDecrypt(
    {
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    ciphertext
  );

  const parsed = JSON.parse(plaintextBuffer.toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Decrypted payload must be a JSON object');
  }

  return parsed;
};
