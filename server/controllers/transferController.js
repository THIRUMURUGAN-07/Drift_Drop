import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import Room from '../models/Room.js';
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

    const sessionId = uuidv4();
    const batchId = uuidv4();
    const roomAccessToken = crypto.randomBytes(32).toString('base64url');
    const roomTokenHash = hashRoomToken(roomAccessToken);

    await Room.create({
      sessionId,
      host: req.user.id,
      guest: null,
      roomTokenHash,
      isLocked: false,
    });

    const transfer = await TransferLog.create({
      batchId,
      parentSessionId: sessionId,
      sessionId,
      sender: req.user.id,
      receiver: null,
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
      transfer: {
        ...populated.toObject(),
        isLocked: false,
      },
      roomAccessToken,
    });
  } catch (error) {
    return next(error);
  }
};

export const createRoomBatch = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const { files } = req.body;

    const room = await Room.findOne({ sessionId })
      .populate('host', 'username')
      .populate('guest', 'username');

    if (!room) {
      return res.status(404).json({
        success: false,
        message: 'Room not found',
        errors: [],
      });
    }

    const hostId = room.host?._id?.toString();
    const guestId = room.guest?._id?.toString() || null;

    if (req.user.id !== hostId && req.user.id !== guestId) {
      return res.status(403).json({
        success: false,
        message: '403 Unauthorized Room Access',
        errors: [],
      });
    }

    const receiverId = req.user.id === hostId ? guestId : hostId;

    const normalizedFiles = files.map((file) => ({
      fileName: sanitizeFileName(file.fileName),
      fileSize: Number(file.fileSize),
      mimeType: file.mimeType.trim(),
      sha256Hash: file.sha256Hash.toLowerCase(),
    }));

    const totalSize = normalizedFiles.reduce((acc, file) => acc + file.fileSize, 0);

    const transfer = await TransferLog.create({
      batchId: uuidv4(),
      parentSessionId: sessionId,
      sessionId,
      sender: req.user.id,
      receiver: receiverId,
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
      message: 'Batch created in active room',
      transfer: {
        ...populated.toObject(),
        isLocked: room.isLocked,
      },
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

    const room = await Room.findOne({ sessionId })
      .select('+roomTokenHash -__v')
      .populate('host', 'username')
      .populate('guest', 'username');

    if (!room) {
      return res.status(404).json({
        success: false,
        message: 'Transfer session not found',
        errors: [],
      });
    }

    const hostId = room.host?._id?.toString();
    const guestId = room.guest?._id?.toString() || null;
    const isHost = hostId === req.user.id;
    const isGuest = Boolean(guestId && guestId === req.user.id);

    if (room.isLocked && !isHost && !isGuest) {
      return res.status(403).json({
        success: false,
        message: '403 Unauthorized Room Access: this room is locked to its paired peers',
        errors: [],
      });
    }

    if (!isHost && !isGuest) {
      const providedHash = hashRoomToken(providedToken);
      if (!providedToken || !safeHashEqual(providedHash, room.roomTokenHash)) {
        return res.status(403).json({
          success: false,
          message: '403 Unauthorized Room Access: invalid or missing room token',
          errors: [],
        });
      }
    }

    const latestTransfer = await TransferLog.findOne({ parentSessionId: sessionId })
      .select('-__v')
      .sort({ createdAt: -1 })
      .populate('sender', 'username')
      .populate('receiver', 'username');

    if (!latestTransfer) {
      return res.status(404).json({
        success: false,
        message: 'Transfer batch not found',
        errors: [],
      });
    }

    return res.status(200).json({
      success: true,
      transfer: {
        ...latestTransfer.toObject(),
        isLocked: room.isLocked,
        host: room.host,
        guest: room.guest,
      },
    });
  } catch (error) {
    return next(error);
  }
};

const applyBatchStatusUpdate = async (req, res, transfer, status) => {
  const room = await Room.findOne({ sessionId: transfer.parentSessionId });
  const hostId = room?.host?.toString();
  const guestId = room?.guest?.toString();

  const isRoomParticipant =
    req.user.id === hostId ||
    req.user.id === guestId ||
    req.user.id === transfer.sender?.toString() ||
    req.user.id === transfer.receiver?.toString();

  if (!isRoomParticipant) {
    return res.status(403).json({
      success: false,
      message: '403 Unauthorized Room Access',
      errors: [],
    });
  }

  const isBatchSender = transfer.sender.toString() === req.user.id;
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

  // Notify peer over Socket.IO when REST fallback completes/cancels/declines a batch
  const io = req.app.get('io');
  if (io && populated) {
    const otherUserId =
      req.user.id === populated.sender?._id?.toString()
        ? populated.receiver?._id?.toString()
        : populated.sender?._id?.toString();

    if (otherUserId) {
      if (status === 'COMPLETED') {
        io.to(`user:${otherUserId}`).emit('transfer-acknowledged', {
          sessionId: populated.parentSessionId,
          batchId: populated.batchId,
          status: populated.status,
          verified: true,
          acknowledgedAt: populated.acknowledgedAt,
          senderId: populated.sender?._id?.toString(),
          senderUsername: populated.sender?.username,
          receiverId: req.user.id,
          receiverUsername: req.user.username,
          by: { id: req.user.id, username: req.user.username },
        });
      } else if (status === 'CANCELLED') {
        io.to(`user:${otherUserId}`).emit('transfer-cancelled', {
          sessionId: populated.parentSessionId,
          batchId: populated.batchId,
          by: { id: req.user.id, username: req.user.username },
          reason: `Cancelled by @${req.user.username}`,
          status: 'CANCELLED',
        });
      } else if (status === 'REJECTED') {
        io.to(`user:${otherUserId}`).emit('transfer-rejected', {
          sessionId: populated.parentSessionId,
          batchId: populated.batchId,
          receiver: { id: req.user.id, username: req.user.username },
          reason: 'Declined by receiver',
          status: 'REJECTED',
        });
      }
    }
  }

  return res.status(200).json({
    success: true,
    message: `Transfer status updated to ${status}`,
    transfer: populated,
  });
};

export const updateTransferStatus = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const { status, batchId } = req.body;

    const query = batchId
      ? { batchId, parentSessionId: sessionId }
      : { parentSessionId: sessionId };

    const transfer = await TransferLog.findOne(query).sort({ createdAt: -1 });
    if (!transfer) {
      return res.status(404).json({
        success: false,
        message: 'Transfer batch not found',
        errors: [],
      });
    }

    return applyBatchStatusUpdate(req, res, transfer, status);
  } catch (error) {
    return next(error);
  }
};

export const updateBatchStatus = async (req, res, next) => {
  try {
    const { batchId } = req.params;
    const { status } = req.body;

    const transfer = await TransferLog.findOne({ batchId });
    if (!transfer) {
      return res.status(404).json({
        success: false,
        message: 'Transfer batch not found',
        errors: [],
      });
    }

    return applyBatchStatusUpdate(req, res, transfer, status);
  } catch (error) {
    return next(error);
  }
};
