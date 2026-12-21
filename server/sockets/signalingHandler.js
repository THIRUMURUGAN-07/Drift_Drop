import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import User from '../models/User.js';
import Room from '../models/Room.js';
import TransferLog from '../models/TransferLog.js';
import Friendship from '../models/Friendship.js';
import { verifyToken } from '../middlewares/authMiddleware.js';
import { addUserSocket, removeUserSocket } from '../utils/presenceStore.js';
import {
  markRoomActive,
  markRoomClosed,
  recordRoomBatchOutcome,
} from '../utils/roomLogHelper.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_ROLES = new Set(['sender', 'receiver']);
const SOCKET_WINDOW_MS = 10_000;
const SOCKET_MAX_EVENTS_PER_WINDOW = 140;

const isValidUuid = (id) => typeof id === 'string' && UUID_REGEX.test(id);

const hashRoomToken = (token) =>
  crypto.createHash('sha256').update(String(token || '')).digest('hex');

const safeHashEqual = (aHex, bHex) => {
  if (typeof aHex !== 'string' || typeof bHex !== 'string' || aHex.length !== bHex.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(aHex, 'hex'), Buffer.from(bHex, 'hex'));
};

const isValidSdp = (sdp) =>
  Boolean(
    sdp &&
      typeof sdp === 'object' &&
      !Array.isArray(sdp) &&
      (sdp.type === 'offer' || sdp.type === 'answer') &&
      typeof sdp.sdp === 'string' &&
      sdp.sdp.length > 0 &&
      sdp.sdp.length <= 65536
  );

const isValidCandidate = (candidate) =>
  Boolean(
    candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      typeof candidate.candidate === 'string' &&
      candidate.candidate.length <= 2048
  );

const sanitizeFileName = (rawName) => {
  const cleaned = String(rawName || 'file')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[/\\]+/g, '_')
    .replace(/\.\.+/g, '.')
    .trim();
  return (cleaned || 'file').slice(0, 255);
};

const checkSocketRateLimit = (socket) => {
  const now = Date.now();
  if (!Array.isArray(socket.data.eventTimestamps)) {
    socket.data.eventTimestamps = [];
  }
  socket.data.eventTimestamps = socket.data.eventTimestamps.filter(
    (ts) => now - ts < SOCKET_WINDOW_MS
  );
  if (socket.data.eventTimestamps.length >= SOCKET_MAX_EVENTS_PER_WINDOW) {
    return false;
  }
  socket.data.eventTimestamps.push(now);
  return true;
};

const broadcastPresenceToFriends = async (io, userId, username, isOnline) => {
  try {
    const accepted = await Friendship.find({
      status: 'ACCEPTED',
      $or: [{ requester: userId }, { recipient: userId }],
    }).select('requester recipient');

    for (const rel of accepted) {
      const friendId =
        rel.requester.toString() === userId
          ? rel.recipient.toString()
          : rel.requester.toString();

      io.to(`user:${friendId}`).emit('friend-presence-updated', {
        userId,
        username,
        isOnline,
      });
    }
  } catch {
    // Presence notification errors must not disrupt signaling
  }
};

const registerSignalingHandler = (io) => {
  // Canonical room map keyed by sessionId
  const activeRooms = new Map();
  const ROOM_IDLE_TTL_MS = 60 * 60 * 1000; // 1 hour

  // Garbage-collect abandoned in-memory rooms with no connected sockets
  const gcInterval = setInterval(() => {
    const cutoff = Date.now() - ROOM_IDLE_TTL_MS;
    for (const [roomKey, entry] of activeRooms.entries()) {
      if (!entry.hostSocketId && !entry.guestSocketId && (entry.lastTouchedAt || 0) < cutoff) {
        activeRooms.delete(roomKey);
      }
    }
  }, 10 * 60 * 1000);
  if (typeof gcInterval.unref === 'function') {
    gcInterval.unref();
  }

  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token || typeof token !== 'string') {
        return next(new Error('Authentication error: token is required'));
      }

      const decoded = verifyToken(token);
      const user = await User.findById(decoded.id).select('-password -__v');
      if (!user) {
        return next(new Error('Authentication error: user not found'));
      }
      if (process.env.REQUIRE_EMAIL_VERIFICATION !== 'false' && !user.isEmailVerified) {
        return next(new Error('Authentication error: account email not verified'));
      }

      socket.user = {
        id: user._id.toString(),
        username: user.username,
        email: user.email,
      };
      return next();
    } catch {
      return next(new Error('Authentication error: invalid or expired token'));
    }
  });

  io.on('connection', async (socket) => {
    socket.join(`user:${socket.user.id}`);

    const { becameOnline } = addUserSocket(socket.user.id, socket.id);
    if (becameOnline) {
      broadcastPresenceToFriends(io, socket.user.id, socket.user.username, true);
    }

    const emitSignalError = (event, reason, ack, status = 400) => {
      socket.emit('signal-error', { event, reason, status });
      socket.emit('room-error', { status, message: reason });
      if (typeof ack === 'function') {
        ack({ ok: false, status, message: reason });
      }
    };

    const guardPayload = (event, payload, ack) => {
      if (!checkSocketRateLimit(socket)) {
        emitSignalError(event, 'Signaling rate limit exceeded. Slow down.', ack, 429);
        return false;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        emitSignalError(event, 'Invalid signaling payload', ack, 400);
        return false;
      }
      return true;
    };

    const resolveBoundParticipant = async (event, sessionId, ack) => {
      if (!isValidUuid(sessionId)) {
        emitSignalError(event, 'Invalid room sessionId', ack, 400);
        return null;
      }

      let room = activeRooms.get(sessionId);
      if (!room) {
        const roomDoc = await Room.findOne({ sessionId })
          .populate('host', 'username')
          .populate('guest', 'username');

        if (!roomDoc) {
          emitSignalError(event, '403 Unauthorized Room Access: room not found', ack, 403);
          return null;
        }

        room = {
          hostId: roomDoc.host?._id?.toString(),
          hostUsername: roomDoc.host?.username || 'host',
          hostSocketId: null,
          guestId: roomDoc.guest?._id?.toString() || null,
          guestUsername: roomDoc.guest?.username || null,
          guestSocketId: null,
          connectionMode: roomDoc.connectionMode || 'QR_LINK',
          activeBatch: null,
          lastTouchedAt: Date.now(),
        };
        activeRooms.set(sessionId, room);
      }

      room.lastTouchedAt = Date.now();

      const isHost = socket.user.id === room.hostId;
      const isGuest = Boolean(room.guestId && socket.user.id === room.guestId);

      if (!isHost && !isGuest) {
        emitSignalError(event, '403 Unauthorized Room Access', ack, 403);
        return null;
      }

      if (isHost && room.hostSocketId !== socket.id) {
        room.hostSocketId = socket.id;
        socket.join(sessionId);
        socket.data.sessionId = sessionId;
        socket.data.role = 'sender';
      } else if (isGuest && room.guestSocketId !== socket.id) {
        room.guestSocketId = socket.id;
        socket.join(sessionId);
        socket.data.sessionId = sessionId;
        socket.data.role = 'receiver';
      }

      const targetSocketId = isHost ? room.guestSocketId : room.hostSocketId;
      const peerUser = isHost
        ? { id: room.guestId, username: room.guestUsername }
        : { id: room.hostId, username: room.hostUsername };

      return { room, isBoundHost: isHost, isBoundGuest: isGuest, targetSocketId, peerUser };
    };

    const emitToPeerSocket = (targetSocketId, eventName, data) => {
      if (!targetSocketId) return false;
      io.to(targetSocketId).emit(eventName, data);
      return true;
    };

    const findTargetBatch = async (sessionId, batchId) => {
      if (batchId && isValidUuid(batchId)) {
        return TransferLog.findOne({ batchId, parentSessionId: sessionId });
      }
      return TransferLog.findOne({ parentSessionId: sessionId }).sort({ createdAt: -1 });
    };

    socket.on('join-room', async (payload, ack) => {
      if (!guardPayload('join-room', payload, ack)) return;
      const { sessionId, role, roomAccessToken } = payload;

      try {
        if (!isValidUuid(sessionId) || !VALID_ROLES.has(role)) {
          emitSignalError('join-room', 'Invalid transfer sessionId or role', ack, 400);
          return;
        }

        const roomDoc = await Room.findOne({ sessionId })
          .select('+roomTokenHash -__v')
          .populate('host', 'username')
          .populate('guest', 'username');

        if (!roomDoc) {
          emitSignalError('join-room', 'Transfer room does not exist', ack, 404);
          return;
        }

        const hostId = roomDoc.host?._id?.toString();
        const existingGuestId = roomDoc.guest?._id?.toString() || null;

        let room = activeRooms.get(sessionId);
        if (!room) {
          room = {
            hostId,
            hostUsername: roomDoc.host?.username || 'host',
            hostSocketId: null,
            guestId: existingGuestId,
            guestUsername: roomDoc.guest?.username || null,
            guestSocketId: null,
            connectionMode: roomDoc.connectionMode || 'QR_LINK',
            activeBatch: null,
            lastTouchedAt: Date.now(),
          };
          activeRooms.set(sessionId, room);
        }

        room.lastTouchedAt = Date.now();

        if (role === 'sender') {
          if (hostId !== socket.user.id) {
            emitSignalError('join-room', '403 Unauthorized Room Access', ack, 403);
            return;
          }
          room.hostSocketId = socket.id;
          room.hostUsername = socket.user.username;
        }

        if (role === 'receiver') {
          if (hostId === socket.user.id) {
            emitSignalError(
              'join-room',
              '403 Unauthorized Room Access: host cannot join as guest',
              ack,
              403
            );
            return;
          }

          if (roomDoc.isLocked && existingGuestId && existingGuestId !== socket.user.id) {
            emitSignalError(
              'join-room',
              '403 Unauthorized Room Access: room is locked to its paired peers',
              ack,
              403
            );
            return;
          }

          if (typeof roomAccessToken !== 'string' || !roomAccessToken.trim()) {
            emitSignalError(
              'join-room',
              '403 Unauthorized Room Access: missing room access token',
              ack,
              403
            );
            return;
          }

          const providedHash = hashRoomToken(roomAccessToken);
          if (!safeHashEqual(providedHash, roomDoc.roomTokenHash)) {
            emitSignalError(
              'join-room',
              '403 Unauthorized Room Access: invalid room access token',
              ack,
              403
            );
            return;
          }

          if (!roomDoc.isLocked || !existingGuestId) {
            roomDoc.guest = socket.user.id;
            roomDoc.isLocked = true;
            roomDoc.roomCodeHash = null;
            roomDoc.roomCodeExpiresAt = null;
            await roomDoc.save();

            const initialBatch = await TransferLog.findOne({ parentSessionId: sessionId }).sort({
              createdAt: 1,
            });
            if (initialBatch && !initialBatch.receiver) {
              initialBatch.receiver = socket.user.id;
              await initialBatch.save();
            }
          }

          await markRoomActive(io, {
            roomId: sessionId,
            guestId: socket.user.id,
            connectionMode: roomDoc.connectionMode,
          });

          room.guestId = socket.user.id;
          room.guestUsername = socket.user.username;
          room.guestSocketId = socket.id;
        }

        room.connectionMode = roomDoc.connectionMode || room.connectionMode;

        socket.join(sessionId);
        socket.data.sessionId = sessionId;
        socket.data.role = role;

        const latestBatch = await TransferLog.findOne({ parentSessionId: sessionId })
          .select('-__v')
          .sort({ createdAt: -1 })
          .populate('sender', 'username')
          .populate('receiver', 'username');

        if (latestBatch && !room.activeBatch) {
          room.activeBatch = {
            batchId: latestBatch.batchId,
            senderId: latestBatch.sender?._id?.toString(),
            receiverId: latestBatch.receiver?._id?.toString() || room.guestId,
          };
        }

        const cleanTransfer = latestBatch
          ? {
              ...latestBatch.toObject(),
              isLocked: roomDoc.isLocked,
              connectionMode: roomDoc.connectionMode,
              host: { _id: room.hostId, username: room.hostUsername },
              guest: room.guestId ? { _id: room.guestId, username: room.guestUsername } : null,
            }
          : null;

        socket.emit('room-joined', {
          sessionId,
          role,
          initiator: role === 'sender',
          connectionMode: roomDoc.connectionMode,
          peerConnected: Boolean(room.hostSocketId && room.guestSocketId),
          transfer: cleanTransfer,
        });

        // Host is ALWAYS initiator: true, Guest is ALWAYS initiator: false
        if (room.hostSocketId && room.guestSocketId) {
          io.to(room.hostSocketId).emit('peer-joined', {
            sessionId,
            connectionMode: roomDoc.connectionMode,
            peerId: room.guestId,
            peerUsername: room.guestUsername,
            peer: { id: room.guestId, username: room.guestUsername },
            initiator: true,
          });
          io.to(room.guestSocketId).emit('peer-joined', {
            sessionId,
            connectionMode: roomDoc.connectionMode,
            peerId: room.hostId,
            peerUsername: room.hostUsername,
            peer: { id: room.hostId, username: room.hostUsername },
            initiator: false,
          });
        }

        if (typeof ack === 'function') ack({ ok: true, transfer: cleanTransfer });
      } catch {
        emitSignalError('join-room', 'Failed to join transfer room', ack, 500);
      }
    });

    // Relay ephemeral ECDH P-256 public key strictly between paired room peers (never stored)
    socket.on('ecdh-public-key', async (payload) => {
      if (!guardPayload('ecdh-public-key', payload)) return;
      const { sessionId, publicKeySpki } = payload;

      const auth = await resolveBoundParticipant('ecdh-public-key', sessionId);
      if (!auth) return;

      if (
        typeof publicKeySpki !== 'string' ||
        publicKeySpki.length < 24 ||
        publicKeySpki.length > 512
      ) {
        emitSignalError('ecdh-public-key', 'Invalid key exchange payload', null, 400);
        return;
      }

      emitToPeerSocket(auth.targetSocketId, 'ecdh-public-key', {
        sessionId,
        publicKeySpki,
        from: { id: socket.user.id, username: socket.user.username },
      });
    });

    const handleAccept = async (payload, ack) => {
      if (!guardPayload('accept-transfer', payload, ack)) return;
      const { sessionId, batchId } = payload;

      const auth = await resolveBoundParticipant('accept-transfer', sessionId, ack);
      if (!auth) return;

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          emitSignalError('accept-transfer', 'Transfer batch not found', ack, 404);
          return;
        }

        if (transfer.sender.toString() === socket.user.id) {
          emitSignalError('accept-transfer', 'Batch sender cannot accept their own transfer', ack, 403);
          return;
        }

        if (transfer.status === 'REJECTED' || transfer.status === 'COMPLETED' || transfer.status === 'CANCELLED') {
          emitSignalError('accept-transfer', `Cannot accept transfer in state ${transfer.status}`, ack, 400);
          return;
        }

        const updated = await TransferLog.findByIdAndUpdate(
          transfer._id,
          { $set: { receiver: socket.user.id, status: 'IN_PROGRESS' } },
          { new: true }
        )
          .populate('sender', 'username')
          .populate('receiver', 'username');

        auth.room.activeBatch = {
          batchId: updated.batchId,
          senderId: updated.sender._id.toString(),
          receiverId: socket.user.id,
        };

        const acceptPayload = {
          sessionId,
          batchId: updated.batchId,
          senderId: updated.sender._id.toString(),
          senderUsername: updated.sender.username,
          receiverId: socket.user.id,
          receiverUsername: socket.user.username,
          receiver: { id: socket.user.id, username: socket.user.username },
          status: updated.status,
        };

        emitToPeerSocket(auth.targetSocketId, 'peer-accepted', acceptPayload);
        emitToPeerSocket(auth.targetSocketId, 'transfer-accepted', acceptPayload);

        if (typeof ack === 'function') {
          ack({ ok: true, batchId: updated.batchId, status: updated.status });
        }
      } catch {
        emitSignalError('accept-transfer', 'Failed to accept transfer', ack, 500);
      }
    };

    const handleReject = async (payload, ack) => {
      if (!guardPayload('reject-transfer', payload, ack)) return;
      const { sessionId, batchId, reason } = payload;

      const auth = await resolveBoundParticipant('reject-transfer', sessionId, ack);
      if (!auth) return;

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          emitSignalError('reject-transfer', 'Transfer batch not found', ack, 404);
          return;
        }

        if (transfer.sender.toString() === socket.user.id) {
          emitSignalError('reject-transfer', 'Batch sender cannot decline their own transfer', ack, 403);
          return;
        }

        const safeReason =
          typeof reason === 'string' && reason.trim()
            ? reason.trim().slice(0, 200)
            : 'Declined by receiver';

        const updated = await TransferLog.findByIdAndUpdate(
          transfer._id,
          { $set: { receiver: socket.user.id, status: 'REJECTED' } },
          { new: true }
        )
          .populate('sender', 'username')
          .populate('receiver', 'username');

        await recordRoomBatchOutcome(io, {
          roomId: sessionId,
          batchId: updated.batchId,
          senderId: updated.sender._id,
          receiverId: socket.user.id,
          senderUsername: updated.sender?.username || '',
          receiverUsername: socket.user.username,
          fileCount: updated.files?.length || 0,
          totalBytes: updated.totalSize || 0,
          status: 'REJECTED',
          files: updated.files || [],
          startedAt: updated.createdAt,
        });

        emitToPeerSocket(auth.targetSocketId, 'transfer-rejected', {
          sessionId,
          batchId: updated.batchId,
          senderId: updated.sender._id.toString(),
          senderUsername: updated.sender.username,
          receiverId: socket.user.id,
          receiverUsername: socket.user.username,
          receiver: { id: socket.user.id, username: socket.user.username },
          reason: safeReason,
          status: updated.status,
        });

        if (typeof ack === 'function') ack({ ok: true, batchId: updated.batchId, status: updated.status });
      } catch {
        emitSignalError('reject-transfer', 'Failed to decline transfer', ack, 500);
      }
    };

    const handlePause = async (payload, ack) => {
      if (!guardPayload('pause-transfer', payload, ack)) return;
      const { sessionId, batchId } = payload;

      const auth = await resolveBoundParticipant('pause-transfer', sessionId, ack);
      if (!auth) return;

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          emitSignalError('pause-transfer', 'Transfer batch not found', ack, 404);
          return;
        }

        if (transfer.status !== 'IN_PROGRESS') {
          emitSignalError('pause-transfer', `Cannot pause transfer in state ${transfer.status}`, ack, 400);
          return;
        }

        transfer.status = 'PAUSED';
        await transfer.save();

        emitToPeerSocket(auth.targetSocketId, 'transfer-paused', {
          sessionId,
          batchId: transfer.batchId,
          pausedBy: { id: socket.user.id, username: socket.user.username },
        });

        if (typeof ack === 'function') ack({ ok: true, batchId: transfer.batchId, status: 'PAUSED' });
      } catch {
        emitSignalError('pause-transfer', 'Failed to pause transfer', ack, 500);
      }
    };

    const handleResume = async (payload, ack) => {
      if (!guardPayload('resume-transfer', payload, ack)) return;
      const { sessionId, batchId } = payload;

      const auth = await resolveBoundParticipant('resume-transfer', sessionId, ack);
      if (!auth) return;

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          emitSignalError('resume-transfer', 'Transfer batch not found', ack, 404);
          return;
        }

        if (transfer.status !== 'PAUSED') {
          emitSignalError('resume-transfer', `Cannot resume transfer in state ${transfer.status}`, ack, 400);
          return;
        }

        transfer.status = 'IN_PROGRESS';
        await transfer.save();

        emitToPeerSocket(auth.targetSocketId, 'transfer-resumed', {
          sessionId,
          batchId: transfer.batchId,
          resumedBy: { id: socket.user.id, username: socket.user.username },
        });

        if (typeof ack === 'function') ack({ ok: true, batchId: transfer.batchId, status: 'IN_PROGRESS' });
      } catch {
        emitSignalError('resume-transfer', 'Failed to resume transfer', ack, 500);
      }
    };

    const handleCancel = async (payload, ack) => {
      if (!guardPayload('cancel-transfer', payload, ack)) return;
      const { sessionId, batchId, reason } = payload;

      const auth = await resolveBoundParticipant('cancel-transfer', sessionId, ack);
      if (!auth) return;

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          if (typeof ack === 'function') ack({ ok: true, status: 'CANCELLED' });
          return;
        }

        const safeReason =
          typeof reason === 'string' && reason.trim()
            ? reason.trim().slice(0, 200)
            : `Cancelled by @${socket.user.username}`;

        if (transfer.status !== 'COMPLETED' && transfer.status !== 'REJECTED') {
          transfer.status = 'CANCELLED';
          await transfer.save();

          await recordRoomBatchOutcome(io, {
            roomId: sessionId,
            batchId: transfer.batchId,
            senderId: transfer.sender,
            receiverId: transfer.receiver,
            senderUsername:
              transfer.sender.toString() === auth.room.hostId
                ? auth.room.hostUsername
                : auth.room.guestUsername || '',
            receiverUsername:
              transfer.receiver?.toString() === auth.room.hostId
                ? auth.room.hostUsername
                : auth.room.guestUsername || '',
            fileCount: transfer.files?.length || 0,
            totalBytes: transfer.totalSize || 0,
            status: 'CANCELLED',
            files: transfer.files || [],
            startedAt: transfer.createdAt,
          });
        }

        emitToPeerSocket(auth.targetSocketId, 'transfer-cancelled', {
          sessionId,
          batchId: transfer.batchId,
          by: { id: socket.user.id, username: socket.user.username },
          reason: safeReason,
          status: 'CANCELLED',
        });

        if (typeof ack === 'function') ack({ ok: true, batchId: transfer.batchId, status: 'CANCELLED' });
      } catch {
        emitSignalError('cancel-transfer', 'Failed to cancel transfer', ack, 500);
      }
    };

    const handleNewBatchOffer = async (payload, ack) => {
      if (!guardPayload('new-batch-offer', payload, ack)) return;
      const { sessionId, batchId: clientBatchId, files } = payload;

      const auth = await resolveBoundParticipant('new-batch-offer', sessionId, ack);
      if (!auth) return;

      if (!Array.isArray(files) || files.length === 0 || files.length > 100) {
        emitSignalError('new-batch-offer', 'Invalid batch file metadata', ack, 400);
        return;
      }

      try {
        const sanitizedFiles = files.map((f) => ({
          fileName: sanitizeFileName(f.fileName),
          fileSize: Number(f.fileSize),
          mimeType: String(f.mimeType || 'application/octet-stream').slice(0, 120),
          sha256Hash: f.sha256Hash ? String(f.sha256Hash).toLowerCase() : '',
        }));

        if (
          sanitizedFiles.some(
            (f) =>
              !Number.isFinite(f.fileSize) ||
              f.fileSize <= 0 ||
              (f.sha256Hash && !/^[a-f0-9]{64}$/.test(f.sha256Hash))
          )
        ) {
          emitSignalError('new-batch-offer', 'Invalid file integrity metadata', ack, 400);
          return;
        }

        const conflictBatch = await TransferLog.findOne({
          parentSessionId: sessionId,
          batchId: { $ne: clientBatchId || '' },
          status: { $in: ['PENDING_ACCEPT', 'IN_PROGRESS', 'PAUSED'] },
        }).select('batchId');

        if (conflictBatch) {
          emitSignalError(
            'new-batch-offer',
            'A transfer is already active in this room — wait for it to finish',
            ack,
            409
          );
          return;
        }

        const totalSize = sanitizedFiles.reduce((acc, f) => acc + f.fileSize, 0);
        const receiverId = auth.isBoundHost ? auth.room.guestId : auth.room.hostId;
        const receiverUsername = auth.isBoundHost ? auth.room.guestUsername : auth.room.hostUsername;

        let batchDoc =
          clientBatchId && isValidUuid(clientBatchId)
            ? await TransferLog.findOne({ batchId: clientBatchId, parentSessionId: sessionId })
            : null;

        if (!batchDoc) {
          batchDoc = await TransferLog.create({
            batchId: clientBatchId && isValidUuid(clientBatchId) ? clientBatchId : uuidv4(),
            parentSessionId: sessionId,
            sessionId,
            sender: socket.user.id,
            receiver: receiverId || null,
            files: sanitizedFiles,
            totalSize,
            status: 'PENDING_ACCEPT',
          });
        }

        auth.room.activeBatch = {
          batchId: batchDoc.batchId,
          senderId: socket.user.id,
          receiverId: receiverId || null,
        };

        if (!auth.targetSocketId) {
          emitSignalError('new-batch-offer', 'Peer is currently offline in this room', ack, 404);
          return;
        }

        emitToPeerSocket(auth.targetSocketId, 'new-batch-offer', {
          sessionId,
          batchId: batchDoc.batchId,
          senderId: socket.user.id,
          senderUsername: socket.user.username,
          receiverId: receiverId || null,
          receiverUsername: receiverUsername || null,
          from: { id: socket.user.id, username: socket.user.username },
          files: sanitizedFiles,
          totalSize,
          status: batchDoc.status,
        });

        if (typeof ack === 'function') ack({ ok: true, batchId: batchDoc.batchId });
      } catch {
        emitSignalError('new-batch-offer', 'Failed to announce new batch', ack, 500);
      }
    };

    const handleOffer = async (payload) => {
      if (!guardPayload('offer', payload)) return;
      const { sessionId, sdp, offer } = payload;
      const resolvedSdp = sdp || offer;
      const auth = await resolveBoundParticipant('offer', sessionId);
      if (!auth) return;

      if (!isValidSdp(resolvedSdp)) {
        emitSignalError('offer', 'Malformed WebRTC SDP offer', null, 400);
        return;
      }
      if (!auth.targetSocketId) {
        emitSignalError('offer', 'Peer has not joined the room yet', null, 404);
        return;
      }

      emitToPeerSocket(auth.targetSocketId, 'offer', {
        sessionId,
        sdp: resolvedSdp,
        from: { id: socket.user.id, username: socket.user.username },
      });
    };

    const handleAnswer = async (payload) => {
      if (!guardPayload('answer', payload)) return;
      const { sessionId, sdp, answer } = payload;
      const resolvedSdp = sdp || answer;
      const auth = await resolveBoundParticipant('answer', sessionId);
      if (!auth) return;

      if (!isValidSdp(resolvedSdp)) {
        emitSignalError('answer', 'Malformed WebRTC SDP answer', null, 400);
        return;
      }
      if (!auth.targetSocketId) {
        emitSignalError('answer', 'Host peer is not connected in room', null, 404);
        return;
      }

      emitToPeerSocket(auth.targetSocketId, 'answer', {
        sessionId,
        sdp: resolvedSdp,
        from: { id: socket.user.id, username: socket.user.username },
      });
    };

    const handleIceCandidate = async (payload) => {
      if (!guardPayload('ice-candidate', payload)) return;
      const { sessionId, candidate } = payload;
      const auth = await resolveBoundParticipant('ice-candidate', sessionId);
      if (!auth) return;

      if (!isValidCandidate(candidate)) {
        emitSignalError('ice-candidate', 'Invalid ICE candidate payload', null, 400);
        return;
      }
      if (!auth.targetSocketId) return;

      emitToPeerSocket(auth.targetSocketId, 'ice-candidate', {
        sessionId,
        candidate,
        from: { id: socket.user.id, username: socket.user.username },
      });
    };

    const handleRenegotiateRequest = async (payload) => {
      if (!guardPayload('renegotiate-request', payload)) return;
      const { sessionId, iceRestart = true } = payload;
      const auth = await resolveBoundParticipant('renegotiate-request', sessionId);
      if (!auth || !auth.room.hostSocketId) return;

      io.to(auth.room.hostSocketId).emit('renegotiate-request', {
        sessionId,
        iceRestart: Boolean(iceRestart),
        from: { id: socket.user.id, username: socket.user.username },
      });
    };

    const handleAcknowledge = async (payload, ack) => {
      if (!guardPayload('transfer-acknowledged', payload, ack)) return;
      const { sessionId, batchId, verified = true } = payload;

      const auth = await resolveBoundParticipant('transfer-acknowledged', sessionId, ack);
      if (!auth) return;

      if (typeof verified !== 'boolean') {
        emitSignalError('transfer-acknowledged', 'Invalid acknowledgment payload', ack, 400);
        return;
      }

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          emitSignalError('transfer-acknowledged', 'Transfer batch not found', ack, 404);
          return;
        }

        if (transfer.sender.toString() === socket.user.id) {
          emitSignalError(
            'transfer-acknowledged',
            'Batch sender cannot acknowledge receipt of their own transfer',
            ack,
            403
          );
          return;
        }

        const now = new Date();
        const nextStatus = verified ? 'COMPLETED' : 'FAILED';
        const updateDoc = {
          receiver: socket.user.id,
          status: nextStatus,
          acknowledgedAt: now,
        };
        if (verified) {
          updateDoc.completedAt = now;
        }

        const updated = await TransferLog.findByIdAndUpdate(
          transfer._id,
          { $set: updateDoc },
          { new: true }
        )
          .populate('sender', 'username')
          .populate('receiver', 'username');

        await recordRoomBatchOutcome(io, {
          roomId: sessionId,
          batchId: updated.batchId,
          senderId: updated.sender._id,
          receiverId: socket.user.id,
          senderUsername: updated.sender?.username || '',
          receiverUsername: socket.user.username,
          fileCount: updated.files?.length || 0,
          totalBytes: updated.totalSize || 0,
          status: nextStatus,
          files: updated.files || [],
          startedAt: updated.createdAt,
        });

        emitToPeerSocket(auth.targetSocketId, 'transfer-acknowledged', {
          sessionId,
          batchId: updated.batchId,
          status: updated.status,
          verified,
          acknowledgedAt: updated.acknowledgedAt,
          senderId: updated.sender._id.toString(),
          senderUsername: updated.sender.username,
          receiverId: socket.user.id,
          receiverUsername: socket.user.username,
          by: { id: socket.user.id, username: socket.user.username },
        });

        if (typeof ack === 'function') {
          ack({ ok: true, batchId: updated.batchId, status: updated.status });
        }
      } catch {
        emitSignalError('transfer-acknowledged', 'Failed to log transfer acknowledgment', ack, 500);
      }
    };

    socket.on('accept-transfer', handleAccept);
    socket.on('transfer-accept', handleAccept);

    socket.on('reject-transfer', handleReject);
    socket.on('transfer-reject', handleReject);

    socket.on('pause-transfer', handlePause);
    socket.on('resume-transfer', handleResume);

    socket.on('cancel-transfer', handleCancel);
    socket.on('new-batch-offer', handleNewBatchOffer);
    socket.on('renegotiate-request', handleRenegotiateRequest);

    socket.on('offer', handleOffer);
    socket.on('webrtc-offer', handleOffer);

    socket.on('answer', handleAnswer);
    socket.on('webrtc-answer', handleAnswer);

    socket.on('ice-candidate', handleIceCandidate);
    socket.on('webrtc-ice-candidate', handleIceCandidate);

    socket.on('transfer-ack', handleAcknowledge);
    socket.on('transfer-acknowledged', handleAcknowledge);

    socket.on('transfer-failed', async (payload) => {
      if (!guardPayload('transfer-failed', payload)) return;
      const { sessionId, batchId, reason } = payload;
      const auth = await resolveBoundParticipant('transfer-failed', sessionId);
      if (!auth) return;

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) return;

        if (
          transfer.status !== 'COMPLETED' &&
          transfer.status !== 'REJECTED' &&
          transfer.status !== 'CANCELLED'
        ) {
          transfer.status = 'FAILED';
          await transfer.save();
          await recordRoomBatchOutcome(io, {
            roomId: sessionId,
            batchId: transfer.batchId,
            senderId: transfer.sender,
            receiverId: transfer.receiver,
            senderUsername:
              transfer.sender.toString() === auth.room.hostId
                ? auth.room.hostUsername
                : auth.room.guestUsername || '',
            receiverUsername:
              transfer.receiver?.toString() === auth.room.hostId
                ? auth.room.hostUsername
                : auth.room.guestUsername || '',
            fileCount: transfer.files?.length || 0,
            totalBytes: transfer.totalSize || 0,
            status: 'FAILED',
            files: transfer.files || [],
            startedAt: transfer.createdAt,
          });
        }

        const safeReason =
          typeof reason === 'string' && reason.trim()
            ? reason.trim().slice(0, 200)
            : 'Peer connection failed';

        emitToPeerSocket(auth.targetSocketId, 'transfer-failed', {
          sessionId,
          batchId: transfer.batchId,
          reason: safeReason,
          status: 'FAILED',
        });
      } catch {
        emitSignalError('transfer-failed', 'Failed to update transfer status', null, 500);
      }
    });

    socket.on('leave-room', async (payload, ack) => {
      if (!guardPayload('leave-room', payload, ack)) return;
      const { sessionId, batchId } = payload;

      const auth = await resolveBoundParticipant('leave-room', sessionId, ack);
      if (!auth) return;

      try {
        if (auth.room.hostSocketId === socket.id) auth.room.hostSocketId = null;
        if (auth.room.guestSocketId === socket.id) auth.room.guestSocketId = null;
        if (!auth.room.hostSocketId && !auth.room.guestSocketId) {
          activeRooms.delete(sessionId);
        }

        socket.leave(sessionId);
        socket.data.sessionId = null;
        socket.data.role = null;

        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (transfer && (transfer.status === 'IN_PROGRESS' || transfer.status === 'PAUSED')) {
          transfer.status = 'CANCELLED';
          await transfer.save();
          await recordRoomBatchOutcome(io, {
            roomId: sessionId,
            batchId: transfer.batchId,
            senderId: transfer.sender,
            receiverId: transfer.receiver,
            senderUsername:
              transfer.sender.toString() === auth.room.hostId
                ? auth.room.hostUsername
                : auth.room.guestUsername || '',
            receiverUsername:
              transfer.receiver?.toString() === auth.room.hostId
                ? auth.room.hostUsername
                : auth.room.guestUsername || '',
            fileCount: transfer.files?.length || 0,
            totalBytes: transfer.totalSize || 0,
            status: 'CANCELLED',
            files: transfer.files || [],
            startedAt: transfer.createdAt,
          });
        }

        await markRoomClosed(io, sessionId);

        emitToPeerSocket(auth.targetSocketId, 'room-closed', {
          sessionId,
          by: { id: socket.user.id, username: socket.user.username },
          reason: `@${socket.user.username} left the room`,
        });

        if (typeof ack === 'function') ack({ ok: true });
      } catch {
        emitSignalError('leave-room', 'Failed to leave room', ack, 500);
      }
    });

    socket.on('disconnect', async () => {
      const { becameOffline } = removeUserSocket(socket.user.id, socket.id);
      if (becameOffline) {
        broadcastPresenceToFriends(io, socket.user.id, socket.user.username, false);
      }

      const { sessionId } = socket.data || {};
      if (!sessionId || !isValidUuid(sessionId)) return;

      const room = activeRooms.get(sessionId);
      let targetSocketId = null;
      if (room) {
        if (room.hostSocketId === socket.id) {
          room.hostSocketId = null;
          targetSocketId = room.guestSocketId;
        }
        if (room.guestSocketId === socket.id) {
          room.guestSocketId = null;
          targetSocketId = room.hostSocketId;
        }
        if (!room.hostSocketId && !room.guestSocketId) {
          activeRooms.delete(sessionId);
        }
      }

      try {
        const transfer = await findTargetBatch(sessionId, room?.activeBatch?.batchId);
        if (transfer && (transfer.status === 'IN_PROGRESS' || transfer.status === 'PAUSED')) {
          transfer.status = 'FAILED';
          await transfer.save();
          await recordRoomBatchOutcome(io, {
            roomId: sessionId,
            batchId: transfer.batchId,
            senderId: transfer.sender,
            receiverId: transfer.receiver,
            senderUsername:
              room && transfer.sender.toString() === room.hostId
                ? room.hostUsername
                : room?.guestUsername || '',
            receiverUsername:
              room && transfer.receiver?.toString() === room.hostId
                ? room.hostUsername
                : room?.guestUsername || '',
            fileCount: transfer.files?.length || 0,
            totalBytes: transfer.totalSize || 0,
            status: 'FAILED',
            files: transfer.files || [],
            startedAt: transfer.createdAt,
          });

          emitToPeerSocket(targetSocketId, 'transfer-failed', {
            sessionId,
            batchId: transfer.batchId,
            reason: 'Peer disconnected before transfer completed',
            status: 'FAILED',
          });
        }
      } catch {
        // Ignore DB cleanup errors on socket teardown
      }

      emitToPeerSocket(targetSocketId, 'peer-disconnected', {
        sessionId,
        user: { id: socket.user.id, username: socket.user.username },
        socketId: socket.id,
      });
    });
  });
};

export default registerSignalingHandler;
