import express from 'express';
import {
  createTransferSession,
  getMyTransfers,
  getTransferBySessionId,
  updateTransferStatus,
} from '../controllers/transferController.js';
import {
  createTransferValidator,
  sessionIdParamValidator,
  updateTransferStatusValidator,
} from '../validators/transferValidator.js';
import validateRequest from '../middlewares/validateRequest.js';
import { protect } from '../middlewares/authMiddleware.js';

const router = express.Router();

router.use(protect);

router.post('/', createTransferValidator, validateRequest, createTransferSession);
router.get('/', getMyTransfers);
router.get('/:sessionId', sessionIdParamValidator, validateRequest, getTransferBySessionId);
router.patch(
  '/:sessionId/status',
  updateTransferStatusValidator,
  validateRequest,
  updateTransferStatus
);

export default router;
