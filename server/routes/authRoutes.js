import express from 'express';
import rateLimit from 'express-rate-limit';
import {
  getMe,
  getPublicKey,
  googleAuth,
  login,
  register,
} from '../controllers/authController.js';
import {
  googleAuthValidator,
  loginValidator,
  registerValidator,
} from '../validators/authValidator.js';
import validateRequest, { sanitizeRequest } from '../middlewares/validateRequest.js';
import decryptAuthPayload from '../middlewares/decryptAuthPayload.js';
import { protect } from '../middlewares/authMiddleware.js';

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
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
router.post(
  '/google',
  authLimiter,
  sanitizeRequest,
  googleAuthValidator,
  validateRequest,
  googleAuth
);
router.get('/me', protect, getMe);

export default router;
