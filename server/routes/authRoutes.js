import express from 'express';
import rateLimit from 'express-rate-limit';
import { register, login, getMe, getPublicKey } from '../controllers/authController.js';
import { registerValidator, loginValidator } from '../validators/authValidator.js';
import validateRequest, { sanitizeRequest } from '../middlewares/validateRequest.js';
import decryptAuthPayload from '../middlewares/decryptAuthPayload.js';
import { protect } from '../middlewares/authMiddleware.js';

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many authentication attempts. Please wait 15 minutes and try again.',
    errors: [],
  },
});

router.get('/public-key', getPublicKey);
router.post(
  '/register',
  authLimiter,
  decryptAuthPayload,
  sanitizeRequest,
  registerValidator,
  validateRequest,
  register
);
router.post(
  '/login',
  authLimiter,
  decryptAuthPayload,
  sanitizeRequest,
  loginValidator,
  validateRequest,
  login
);
router.get('/me', protect, getMe);

export default router;
