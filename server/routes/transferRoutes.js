import express from 'express';
import {
  clearAllRoomLogs,
  createRoomBatch,
  createTransferSession,
  deleteRoomLog,
  getIceServersConfig,
  getRoomLogs,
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
router.get('/ice-servers', getIceServersConfig);
router.post('/:sessionId/batch', createBatchValidator, validateRequest, createRoomBatch);
router.get('/', getRoomLogs);
router.delete('/clear', clearAllRoomLogs);
router.delete('/closed/clear', clearAllRoomLogs);
router.get('/:sessionId', sessionIdParamValidator, validateRequest, getTransferBySessionId);
router.delete('/:sessionId', sessionIdParamValidator, validateRequest, deleteRoomLog);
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
