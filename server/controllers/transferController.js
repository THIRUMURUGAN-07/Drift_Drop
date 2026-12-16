import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import TransferLog from '../models/TransferLog.js';

const sanitizeFileName = (rawName) => {
  const cleaned = String(rawName || 'file')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/\\]+/g, '_')
    .replace(/\.\.+/g, '.')
    .trim();
  return cleaned || 'file';
};

const hashRoomToken = (token) =>
  crypto.createHash('sha256').update(String(token || '')).digest('hex');

const safeHashEqual = (aHex, bHex) => {
  if (typeof aHex !== 'string' || typeof bHex !== 'string' || aHex.length !== bHex.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
};

const emitLogUpdate = async (req, transfer) => {
  const io = req.app.get('io');
  if (!io || !transfer) return;

  const populated = await TransferLog.findById(transfer._id)
    .select('-__v')
    .populate('sender', 'username')
    .populate('receiver', 'username');

  if (!populated) return;

  const senderId = populated.sender?._id?.toString() || populated.sender?.toString();
  const receiverId = populated.receiver?._id?.toString() || populated.receiver?.toString();

  if (senderId) {
    io.to(`user:${senderId}`).emit('transfer-log-updated', { transfer: populated });
  }
  if (receiverId && receiverId !== senderId) {
    io.to(`user:${receiverId}`).emit('transfer-log-updated', { transfer: populated });
  }
};

export const createTransferSession = async (req, res, next) => {
  try {
    const { files } = req.body;

    const normalizedFiles = files.map((file) => ({
      fileName: sanitizeFileName(file.fileName),
      fileSize: Number(file.fileSize),
      mimeType: file.mimeType.trim(),
      sha256Hash: file.sha256Hash.toLowerCase(),
    }));

    const totalSize = normalizedFiles.reduce((acc, file) => acc + file.fileSize, 0);

    // Generate cryptographically random room access token; store only its digest
    const roomAccessToken = crypto.randomBytes(32).toString('base64url');
    const roomTokenHash = hashRoomToken(roomAccessToken);

    const transfer = await TransferLog.create({
      sessionId: uuidv4(),
      sender: req.user.id,
      batchSender: req.user.id,
      roomTokenHash,
      isLocked: false,
      files: normalizedFiles,
      totalSize,
      status: 'PENDING_ACCEPT',
    });

    const populated = await TransferLog.findById(transfer._id)
      .select('-__v')
      .populate('sender', 'username')
      .populate('receiver', 'username');

    await emitLogUpdate(req, transfer);

    return res.status(201).json({
      success: true,
      message: 'Transfer session created',
      transfer: populated,
      roomAccessToken,
    });
  } catch (error) {
    return next(error);
  }
};

export const getMyTransfers = async (req, res, next) => {
  try {
    const transfers = await TransferLog.find({
      $or: [{ sender: req.user.id }, { receiver: req.user.id }],
    })
      .select('-__v')
      .sort({ createdAt: -1 })
      .limit(30)
      .populate('sender', 'username')
      .populate('receiver', 'username');

    return res.status(200).json({
      success: true,
      transfers,
    });
  } catch (error) {
    return next(error);
  }
};

export const getTransferBySessionId = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const providedToken = req.headers['x-room-token'];

    const transfer = await TransferLog.findOne({ sessionId })
      .select('+roomTokenHash -__v')
      .populate('sender', 'username')
      .populate('receiver', 'username');

    if (!transfer) {
      return res.status(404).json({
        success: false,
        message: 'Transfer session not found',
        errors: [],
      });
    }

    const isSender = transfer.sender?._id?.toString() === req.user.id;
    const hasReceiver = Boolean(transfer.receiver);
    const isReceiver = hasReceiver && transfer.receiver._id.toString() === req.user.id;

    // Strictly isolate locked rooms to the 2 bound participants
    if (transfer.isLocked && !isSender && !isReceiver) {
      return res.status(403).json({
        success: false,
        message: '403 Unauthorized Room Access: this room is locked to its paired peers',
        errors: [],
      });
    }

    // Before room lock, non-sender must present the valid roomAccessToken
    if (!isSender && !isReceiver) {
      const providedHash = hashRoomToken(providedToken);
      if (!providedToken || !safeHashEqual(providedHash, transfer.roomTokenHash)) {
        return res.status(403).json({
          success: false,
          message: '403 Unauthorized Room Access: invalid or missing room token',
          errors: [],
        });
      }
    }

    const sanitizedTransfer = transfer.toObject();
    delete sanitizedTransfer.roomTokenHash;

    return res.status(200).json({
      success: true,
      transfer: sanitizedTransfer,
    });
  } catch (error) {
    return next(error);
  }
};

export const updateTransferStatus = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const { status } = req.body;

    const transfer = await TransferLog.findOne({ sessionId });

    if (!transfer) {
      return res.status(404).json({
        success: false,
        message: 'Transfer session not found',
        errors: [],
      });
    }

    const isSender = transfer.sender.toString() === req.user.id;
    const isBatchSender = (transfer.batchSender || transfer.sender).toString() === req.user.id;
    const hasReceiver = Boolean(transfer.receiver);
    const isReceiver = hasReceiver && transfer.receiver.toString() === req.user.id;

    if (!isSender && !isReceiver) {
      return res.status(403).json({
        success: false,
        message: '403 Unauthorized Room Access',
        errors: [],
      });
    }

    // Active batch sender cannot accept, decline, or acknowledge their own batch
    if (isBatchSender && ['IN_PROGRESS', 'REJECTED', 'COMPLETED'].includes(status)) {
      return res.status(403).json({
        success: false,
        message: 'Only the receiving peer can perform this transfer action',
        errors: [],
      });
    }

    transfer.status = status;

    if (status === 'COMPLETED') {
      const now = new Date();
      transfer.acknowledgedAt = now;
      transfer.completedAt = now;
    }

    await transfer.save();

    const populated = await TransferLog.findById(transfer._id)
      .select('-__v')
      .populate('sender', 'username')
      .populate('receiver', 'username');

    await emitLogUpdate(req, transfer);

    return res.status(200).json({
      success: true,
      message: `Transfer status updated to ${status}`,
      transfer: populated,
    });
  } catch (error) {
    return next(error);
  }
};
