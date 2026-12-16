import { decryptAuthPayload } from '../utils/payloadCrypto.js';

const decryptAuthPayloadMiddleware = (req, res, next) => {
  const { encryptedPayload } = req.body || {};

  if (typeof encryptedPayload !== 'string' || !encryptedPayload.trim()) {
    return res.status(400).json({
      success: false,
      message: 'Encrypted authentication payload is required',
      errors: [],
    });
  }

  try {
    const decrypted = decryptAuthPayload(encryptedPayload);
    req.body = decrypted;
    return next();
  } catch {
    return res.status(400).json({
      success: false,
      code: 'KEY_ROTATED_OR_INVALID',
      message: 'Unable to decrypt authentication payload. Refreshing security key and retry.',
      errors: [],
    });
  }
};

export default decryptAuthPayloadMiddleware;
