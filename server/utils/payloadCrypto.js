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
const RSA_MODULUS_BYTES = 256; // 2048 bits / 8
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export const getPublicKeySpkiBase64 = () => publicKeySpkiBase64;

/**
 * Decrypts hybrid envelope payloads formatted as:
 * [ 256-byte RSA-OAEP(32-byte AES key) | 12-byte AES-GCM IV | AES-GCM ciphertext + 16-byte tag ]
 * Also accepts direct RSA-OAEP ciphertext (256 bytes exact) for backward compatibility.
 */
export const decryptAuthPayload = (encryptedBase64) => {
  if (typeof encryptedBase64 !== 'string' || !encryptedBase64.trim()) {
    throw new Error('Encrypted payload must be a non-empty Base64 string');
  }

  const envelope = Buffer.from(encryptedBase64, 'base64');
  if (envelope.length < RSA_MODULUS_BYTES) {
    throw new Error('Encrypted payload is malformed or truncated');
  }

  let plaintextUtf8;

  if (envelope.length === RSA_MODULUS_BYTES) {
    // Legacy direct RSA-OAEP payload (<= 190 bytes plaintext)
    const decrypted = crypto.privateDecrypt(
      {
        key: privateKey,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      envelope
    );
    plaintextUtf8 = decrypted.toString('utf8');
  } else {
    if (envelope.length <= RSA_MODULUS_BYTES + GCM_IV_BYTES + GCM_TAG_BYTES) {
      throw new Error('Hybrid encrypted payload is incomplete');
    }

    const wrappedKey = envelope.subarray(0, RSA_MODULUS_BYTES);
    const iv = envelope.subarray(RSA_MODULUS_BYTES, RSA_MODULUS_BYTES + GCM_IV_BYTES);
    const cipherWithTag = envelope.subarray(RSA_MODULUS_BYTES + GCM_IV_BYTES);
    const authTag = cipherWithTag.subarray(cipherWithTag.length - GCM_TAG_BYTES);
    const ciphertext = cipherWithTag.subarray(0, cipherWithTag.length - GCM_TAG_BYTES);

    const aesKey = crypto.privateDecrypt(
      {
        key: privateKey,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      wrappedKey
    );

    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAuthTag(authTag);
    const plainBuffer = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    plaintextUtf8 = plainBuffer.toString('utf8');
  }

  const parsed = JSON.parse(plaintextUtf8);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Decrypted payload must be a JSON object');
  }

  return parsed;
};
