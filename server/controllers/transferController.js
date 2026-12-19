import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import Room from '../models/Room.js';
import RoomLog from '../models/RoomLog.js';
import TransferLog from '../models/TransferLog.js';
import User from '../models/User.js';
import Friendship, { buildPairKey } from '../models/Friendship.js';
import { generateUniqueRoomCode, hashRoomCode, normalizeRoomCode } from '../utils/roomCode.js';
import {
  emitRoomLogDeleted,
  emitRoomLogsCleared,
  emitRoomLogUpdated,
  markRoomActive,
  markRoomClosed,
  populateRoomLog,
  pruneRoomLogIfEligible,
  recordRoomBatchOutcome,
} from '../utils/roomLogHelper.js';
import { isUserOnline } from '../utils/presenceStore.js';
import { buildIceServersConfig } from '../utils/iceServers.js';

const ROOM_CODE_TTL_MS = 20 * 60 * 1000; // 20 minutes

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

export const createTransferSession = async (req, res, next) => {
  try {
    const { files } = req.body;

    const normalizedFiles = files.map((file) => ({
      fileName: sanitizeFileName(file.fileName),
      fileSize: Number(file.fileSize),
      mimeType: file.mimeType.trim(),
      sha256Hash: file.sha256Hash ? file.sha256Hash.toLowerCase() : '',
    }));

    const totalSize = normalizedFiles.reduce((acc, file) => acc + file.fileSize, 0);

    const sessionId = uuidv4();
    const batchId = uuidv4();
    const roomAccessToken = crypto.randomBytes(32).toString('base64url');
    const roomTokenHash = hashRoomToken(roomAccessToken);

    const { roomCode, roomCodeHash } = await generateUniqueRoomCode(Room);
    const roomCodeExpiresAt = new Date(Date.now() + ROOM_CODE_TTL_MS);

    await Room.create({
      sessionId,
      connectionMode: 'QR_LINK',
      host: req.user.id,
      guest: null,
      roomTokenHash,
      roomCodeHash,
      roomCodeExpiresAt,
      isLocked: false,
    });

    await RoomLog.create({
      roomId: sessionId,
      roomCode,
      connectionMode: 'QR_LINK',
      host: req.user.id,
      guest: null,
      status: 'WAITING',
      totalBatches: 0,
      totalFiles: 0,
      totalBytes: 0,
      openedAt: new Date(),
      lastActivityAt: new Date(),
      batches: [],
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

    const io = req.app.get('io');
    await emitRoomLogUpdated(io, sessionId);

    return res.status(201).json({
      success: true,
      message: 'Transfer session created',
      transfer: {
        ...populated.toObject(),
        isLocked: false,
        connectionMode: 'QR_LINK',
      },
      roomAccessToken,
      roomCode,
      roomCodeExpiresAt,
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

    // Prevent simultaneous duplicate active batch collisions in the same room
    const activeBatch = await TransferLog.findOne({
      parentSessionId: sessionId,
      status: { $in: ['PENDING_ACCEPT', 'IN_PROGRESS', 'PAUSED'] },
    }).select('batchId sender');

    if (activeBatch) {
      return res.status(409).json({
        success: false,
        message: 'A transfer is already active in this room — wait for it to finish or cancel it first.',
        errors: [],
      });
    }

    const receiverId = req.user.id === hostId ? guestId : hostId;

    const normalizedFiles = files.map((file) => ({
      fileName: sanitizeFileName(file.fileName),
      fileSize: Number(file.fileSize),
      mimeType: file.mimeType.trim(),
      sha256Hash: file.sha256Hash ? file.sha256Hash.toLowerCase() : '',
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

    return res.status(201).json({
      success: true,
      message: 'Batch created in active room',
      transfer: {
        ...populated.toObject(),
        isLocked: room.isLocked,
        connectionMode: room.connectionMode,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const joinRoomByCode = async (req, res, next) => {
  try {
    const normalized = normalizeRoomCode(req.body.code);
    if (!normalized) {
      return res.status(400).json({
        success: false,
        message: 'Invalid room code format. Expected XXXX-XXXX.',
        errors: [],
      });
    }

    const codeHash = hashRoomCode(normalized);
    const room = await Room.findOne({ roomCodeHash: codeHash })
      .select('+roomTokenHash +roomCodeHash -__v')
      .populate('host', 'username');

    if (!room) {
      return res.status(404).json({
        success: false,
        message: 'Invalid or expired room code',
        errors: [],
      });
    }

    if (!room.roomCodeExpiresAt || room.roomCodeExpiresAt < new Date()) {
      return res.status(410).json({
        success: false,
        message: 'This room code has expired. Ask the host to create a new room.',
        errors: [],
      });
    }

    if (room.isLocked) {
      return res.status(403).json({
        success: false,
        message: 'This room is already locked to another paired peer.',
        errors: [],
      });
    }

    const hostId = room.host?._id?.toString();
    if (hostId === req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'You cannot join your own room as the receiving peer.',
        errors: [],
      });
    }

    const freshRoomAccessToken = crypto.randomBytes(32).toString('base64url');
    room.guest = req.user.id;
    room.isLocked = true;
    room.connectionMode = 'ROOM_CODE';
    room.roomTokenHash = hashRoomToken(freshRoomAccessToken);
    room.roomCodeHash = null;
    room.roomCodeExpiresAt = null;
    await room.save();

    await TransferLog.updateMany(
      { parentSessionId: room.sessionId, receiver: null },
      { $set: { receiver: req.user.id } }
    );

    const io = req.app.get('io');
    await markRoomActive(io, {
      roomId: room.sessionId,
      guestId: req.user.id,
      connectionMode: 'ROOM_CODE',
    });

    return res.status(200).json({
      success: true,
      message: 'Room code verified. Establishing end-to-end encrypted session…',
      sessionId: room.sessionId,
      roomAccessToken: freshRoomAccessToken,
      connectionMode: 'ROOM_CODE',
      host: {
        id: hostId,
        username: room.host?.username || 'peer',
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const createDirectFriendInvite = async (req, res, next) => {
  try {
    const { friendId } = req.body;
    if (String(friendId) === req.user.id) {
      return res.status(400).json({
        success: false,
        message: 'Cannot invite yourself',
        errors: [],
      });
    }

    const pairKey = buildPairKey(req.user.id, friendId);
    const friendship = await Friendship.findOne({ pairKey, status: 'ACCEPTED' });
    if (!friendship) {
      return res.status(403).json({
        success: false,
        message: 'Direct connect is restricted to accepted friends.',
        errors: [],
      });
    }

    const friendUser = await User.findById(friendId).select('_id username');
    if (!friendUser) {
      return res.status(404).json({
        success: false,
        message: 'Friend account not found',
        errors: [],
      });
    }

    if (!isUserOnline(friendId)) {
      return res.status(400).json({
        success: false,
        message: `@${friendUser.username} is currently offline.`,
        errors: [],
      });
    }

    const sessionId = uuidv4();
    const roomAccessToken = crypto.randomBytes(32).toString('base64url');

    await Room.create({
      sessionId,
      connectionMode: 'FRIEND_DIRECT',
      host: req.user.id,
      guest: friendId,
      roomTokenHash: hashRoomToken(roomAccessToken),
      roomCodeHash: null,
      roomCodeExpiresAt: null,
      isLocked: true,
    });

    await RoomLog.create({
      roomId: sessionId,
      roomCode: null,
      connectionMode: 'FRIEND_DIRECT',
      host: req.user.id,
      guest: friendId,
      status: 'WAITING',
      totalBatches: 0,
      totalFiles: 0,
      totalBytes: 0,
      openedAt: new Date(),
      lastActivityAt: new Date(),
      batches: [],
    });

    const io = req.app.get('io');
    await emitRoomLogUpdated(io, sessionId);

    if (io) {
      io.to(`user:${friendId}`).emit('incoming-friend-invite', {
        sessionId,
        connectionMode: 'FRIEND_DIRECT',
        from: {
          id: req.user.id,
          username: req.user.username,
        },
        createdAt: new Date().toISOString(),
      });
    }

    return res.status(201).json({
      success: true,
      message: `Invite sent to @${friendUser.username}`,
      sessionId,
      connectionMode: 'FRIEND_DIRECT',
      friend: {
        id: friendUser._id.toString(),
        username: friendUser.username,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const respondDirectFriendInvite = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const { action } = req.body;

    const room = await Room.findOne({ sessionId, connectionMode: 'FRIEND_DIRECT' })
      .select('+roomTokenHash -__v')
      .populate('host', 'username')
      .populate('guest', 'username');

    if (!room) {
      return res.status(404).json({
        success: false,
        message: 'Direct room invite not found or expired',
        errors: [],
      });
    }

    const hostId = room.host?._id?.toString();
    const guestId = room.guest?._id?.toString();

    if (guestId !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: '403 Unauthorized Room Invite',
        errors: [],
      });
    }

    const io = req.app.get('io');

    if (action === 'DECLINE') {
      await markRoomClosed(io, sessionId);
      if (io && hostId) {
        io.to(`user:${hostId}`).emit('friend-invite-declined', {
          sessionId,
          by: { id: req.user.id, username: req.user.username },
        });
      }
      return res.status(200).json({
        success: true,
        action: 'DECLINE',
        message: 'Direct connection invite declined',
      });
    }

    const freshRoomAccessToken = crypto.randomBytes(32).toString('base64url');
    room.roomTokenHash = hashRoomToken(freshRoomAccessToken);
    room.isLocked = true;
    await room.save();

    await markRoomActive(io, {
      roomId: sessionId,
      guestId: req.user.id,
      connectionMode: 'FRIEND_DIRECT',
    });

    if (io && hostId) {
      io.to(`user:${hostId}`).emit('friend-invite-accepted', {
        sessionId,
        peer: { id: req.user.id, username: req.user.username },
      });
    }

    return res.status(200).json({
      success: true,
      action: 'ACCEPT',
      sessionId,
      roomAccessToken: freshRoomAccessToken,
      connectionMode: 'FRIEND_DIRECT',
      host: {
        id: hostId,
        username: room.host?.username || 'peer',
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const getIceServersConfig = async (req, res) => {
  const config = buildIceServersConfig();
  return res.status(200).json({
    success: true,
    ...config,
  });
};

export const getRoomLogs = async (req, res, next) => {
  try {
    const roomLogs = await populateRoomLog(
      RoomLog.find({
        $or: [{ host: req.user.id }, { guest: req.user.id }],
        deletedBy: { $ne: req.user.id },
      })
        .select('-deletedBy')
        .sort({ lastActivityAt: -1 })
        .limit(30)
    );

    return res.status(200).json({
      success: true,
      roomLogs,
      transfers: roomLogs,
    });
  } catch (error) {
    return next(error);
  }
};

export const deleteRoomLog = async (req, res, next) => {
  try {
    const { sessionId } = req.params;
    const roomLog = await RoomLog.findOne({ roomId: sessionId });

    if (!roomLog) {
      return res.status(404).json({
        success: false,
        message: 'Room log not found',
        errors: [],
      });
    }

    const hostId = roomLog.host?.toString();
    const guestId = roomLog.guest?.toString() || null;

    if (req.user.id !== hostId && req.user.id !== guestId) {
      return res.status(403).json({
        success: false,
        message: '403 Unauthorized Room Access',
        errors: [],
      });
    }

    const updated = await RoomLog.findOneAndUpdate(
      { _id: roomLog._id },
      { $addToSet: { deletedBy: req.user.id } },
      { new: true }
    );

    await pruneRoomLogIfEligible(updated);

    const io = req.app.get('io');
    emitRoomLogDeleted(io, req.user.id, { roomId: sessionId });

    return res.status(200).json({
      success: true,
      message: 'Room log deleted',
      roomId: sessionId,
    });
  } catch (error) {
    return next(error);
  }
};

export const clearAllRoomLogs = async (req, res, next) => {
  try {
    const visibleLogs = await RoomLog.find({
      $or: [{ host: req.user.id }, { guest: req.user.id }],
      deletedBy: { $ne: req.user.id },
    }).select('_id roomId host guest status deletedBy');

    const clearedIds = visibleLogs.map((log) => log.roomId);
    const visibleObjectIds = visibleLogs.map((log) => log._id);

    if (visibleObjectIds.length > 0) {
      await RoomLog.updateMany(
        { _id: { $in: visibleObjectIds } },
        { $addToSet: { deletedBy: req.user.id } }
      );

      const prunableRoomIds = [];
      for (const log of visibleLogs) {
        if (log.status === 'WAITING' || log.status === 'ACTIVE') {
          continue;
        }
        const participants = [log.host?.toString(), log.guest?.toString()].filter(Boolean);
        const deletedSet = new Set([
          ...(log.deletedBy || []).map((id) => id.toString()),
          req.user.id,
        ]);
        if (participants.length > 0 && participants.every((pId) => deletedSet.has(pId))) {
          prunableRoomIds.push(log.roomId);
        }
      }

      if (prunableRoomIds.length > 0) {
        await RoomLog.deleteMany({
          roomId: { $in: prunableRoomIds },
          status: { $nin: ['WAITING', 'ACTIVE'] },
        });
        await TransferLog.deleteMany({ parentSessionId: { $in: prunableRoomIds } });
      }
    }

    const io = req.app.get('io');
    if (clearedIds.length > 0) {
      emitRoomLogsCleared(io, req.user.id, { roomIds: clearedIds });
    }

    return res.status(200).json({
      success: true,
      message: 'Transfer logs cleared',
      clearedIds,
    });
  } catch (error) {
    return next(error);
  }
};

export const clearClosedRoomLogs = clearAllRoomLogs;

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

    if (!latestTransfer && room.connectionMode !== 'FRIEND_DIRECT') {
      return res.status(404).json({
        success: false,
        message: 'Transfer batch not found',
        errors: [],
      });
    }

    return res.status(200).json({
      success: true,
      room: {
        sessionId: room.sessionId,
        connectionMode: room.connectionMode,
        isLocked: room.isLocked,
        host: room.host,
        guest: room.guest,
      },
      transfer: latestTransfer
        ? {
            ...latestTransfer.toObject(),
            isLocked: room.isLocked,
            connectionMode: room.connectionMode,
            host: room.host,
            guest: room.guest,
          }
        : null,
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
  if (isBatchSender && ['REJECTED', 'COMPLETED'].includes(status)) {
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

  const io = req.app.get('io');

  if (['COMPLETED', 'CANCELLED', 'REJECTED', 'FAILED'].includes(status)) {
    await recordRoomBatchOutcome(io, {
      roomId: transfer.parentSessionId,
      batchId: transfer.batchId,
      senderId: transfer.sender,
      receiverId: transfer.receiver,
      senderUsername: populated?.sender?.username || '',
      receiverUsername: populated?.receiver?.username || '',
      fileCount: transfer.files?.length || 0,
      totalBytes: transfer.totalSize || 0,
      status,
      files: transfer.files || [],
      startedAt: transfer.createdAt,
    });
  }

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
      } else if (status === 'PAUSED') {
        io.to(`user:${otherUserId}`).emit('transfer-paused', {
          sessionId: populated.parentSessionId,
          batchId: populated.batchId,
          pausedBy: { id: req.user.id, username: req.user.username },
        });
      } else if (status === 'IN_PROGRESS') {
        io.to(`user:${otherUserId}`).emit('transfer-resumed', {
          sessionId: populated.parentSessionId,
          batchId: populated.batchId,
          resumedBy: { id: req.user.id, username: req.user.username },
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
