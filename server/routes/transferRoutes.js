import express from 'express';
import {
  createRoomBatch,
  createTransferSession,
  getMyTransfers,
  getTransferBySessionId,
  updateBatchStatus,
  updateTransferStatus,
} from '../controllers/transferController.js';
import {
  createBatchValidator,
  createTransferValidator,
  sessionIdParamValidator,
  updateBatchStatusValidator,
  updateTransferStatusValidator,
} from '../validators/transferValidator.js';
import validateRequest from '../middlewares/validateRequest.js';
import { protect } from '../middlewares/authMiddleware.js';

const router = express.Router();

router.use(protect);

router.post('/', createTransferValidator, validateRequest, createTransferSession);
router.post('/:sessionId/batch', createBatchValidator, validateRequest, createRoomBatch);
router.get('/', getMyTransfers);
router.get('/:sessionId', sessionIdParamValidator, validateRequest, getTransferBySessionId);
router.patch(
  '/:sessionId/status',
  updateTransferStatusValidator,
  validateRequest,
  updateTransferStatus
);
router.patch(
  '/batch/:batchId/status',
  updateBatchStatusValidator,
  validateRequest,
  updateBatchStatus
);

export default router;
