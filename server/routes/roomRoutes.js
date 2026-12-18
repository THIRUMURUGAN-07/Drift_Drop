import express from 'express';
import rateLimit from 'express-rate-limit';
import {
  clearAllRoomLogs,
  createDirectFriendInvite,
  deleteRoomLog,
  getRoomLogs,
  joinRoomByCode,
  respondDirectFriendInvite,
} from '../controllers/transferController.js';
import {
  directInviteValidator,
  joinByCodeValidator,
  respondDirectInviteValidator,
  sessionIdParamValidator,
} from '../validators/transferValidator.js';
import validateRequest from '../middlewares/validateRequest.js';
import { protect } from '../middlewares/authMiddleware.js';

const router = express.Router();

router.use(protect);

const joinByCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${req.ip}:${req.user?.id || 'anon'}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many failed room code attempts. Please wait 15 minutes before trying again.',
    errors: [],
  },
});

router.get('/logs', getRoomLogs);
router.delete('/logs/clear', clearAllRoomLogs);
router.delete('/logs/closed/clear', clearAllRoomLogs);
router.delete('/logs/:sessionId', sessionIdParamValidator, validateRequest, deleteRoomLog);
router.post('/join-by-code', joinByCodeLimiter, joinByCodeValidator, validateRequest, joinRoomByCode);
router.post('/direct-invite', directInviteValidator, validateRequest, createDirectFriendInvite);
router.post(
  '/direct-invite/:sessionId/respond',
  respondDirectInviteValidator,
  validateRequest,
  respondDirectFriendInvite
);

export default router;
