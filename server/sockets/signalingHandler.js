import crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import User from '../models/User.js';
import Room from '../models/Room.js';
import TransferLog from '../models/TransferLog.js';
import { verifyToken } from '../middlewares/authMiddleware.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_ROLES = new Set(['sender', 'receiver']);
const SOCKET_WINDOW_MS = 10_000;
const SOCKET_MAX_EVENTS_PER_WINDOW = 100;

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

const emitTransferLogUpdated = async (io, transferId) => {
  const populated = await TransferLog.findById(transferId)
    .select('-__v')
    .populate('sender', 'username')
    .populate('receiver', 'username');

  if (!populated) return null;

  const senderId = populated.sender?._id?.toString();
  const receiverId = populated.receiver?._id?.toString();

  if (senderId) {
    io.to(`user:${senderId}`).emit('transfer-log-updated', { transfer: populated });
  }
  if (receiverId && receiverId !== senderId) {
    io.to(`user:${receiverId}`).emit('transfer-log-updated', { transfer: populated });
  }

  return populated;
};

const registerSignalingHandler = (io) => {
  // In-memory strict binding of host/guest userIds, socketIds, and current batch per room
  const activeRooms = new Map();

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

  io.on('connection', (socket) => {
    socket.join(`user:${socket.user.id}`);

    const guardPayload = (payload, ack) => {
      if (!checkSocketRateLimit(socket)) {
        socket.emit('room-error', { status: 429, message: 'Signaling rate limit exceeded. Slow down.' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Rate limit exceeded' });
        return false;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        socket.emit('room-error', { status: 400, message: 'Invalid signaling payload' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Invalid payload' });
        return false;
      }
      return true;
    };

    const assertBoundParticipant = (sessionId, ack) => {
      if (!isValidUuid(sessionId) || socket.data.sessionId !== sessionId) {
        socket.emit('room-error', { status: 403, message: '403 Unauthorized Room Access' });
        if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
        return null;
      }

      const room = activeRooms.get(sessionId);
      if (!room) {
        socket.emit('room-error', { status: 403, message: '403 Unauthorized Room Access' });
        if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
        return null;
      }

      const isBoundHost =
        socket.user.id === room.hostId && socket.id === room.hostSocketId;
      const isBoundGuest =
        room.guestId &&
        socket.user.id === room.guestId &&
        socket.id === room.guestSocketId;

      if (!isBoundHost && !isBoundGuest) {
        socket.emit('room-error', { status: 403, message: '403 Unauthorized Room Access' });
        if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
        return null;
      }

      const targetSocketId = isBoundHost ? room.guestSocketId : room.hostSocketId;
      const peerUser = isBoundHost
        ? { id: room.guestId, username: room.guestUsername }
        : { id: room.hostId, username: room.hostUsername };

      return { room, isBoundHost, isBoundGuest, targetSocketId, peerUser };
    };

    const emitToPeerOnly = (sessionId, targetSocketId, eventName, data) => {
      if (targetSocketId) {
        io.to(targetSocketId).emit(eventName, data);
      } else {
        socket.to(sessionId).emit(eventName, data);
      }
    };

    const findTargetBatch = async (sessionId, batchId) => {
      if (batchId && isValidUuid(batchId)) {
        return TransferLog.findOne({ batchId, parentSessionId: sessionId });
      }
      return TransferLog.findOne({ parentSessionId: sessionId }).sort({ createdAt: -1 });
    };

    socket.on('join-room', async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, role, roomAccessToken } = payload;

      try {
        if (!isValidUuid(sessionId) || !VALID_ROLES.has(role)) {
          socket.emit('room-error', { status: 400, message: 'Invalid transfer sessionId or role' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Invalid sessionId or role' });
          return;
        }

        const roomDoc = await Room.findOne({ sessionId })
          .select('+roomTokenHash -__v')
          .populate('host', 'username')
          .populate('guest', 'username');

        if (!roomDoc) {
          socket.emit('room-error', { status: 404, message: 'Transfer room does not exist' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Room not found' });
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
            activeBatch: null,
          };
          activeRooms.set(sessionId, room);
        }

        if (role === 'sender') {
          if (hostId !== socket.user.id) {
            socket.emit('room-error', { status: 403, message: '403 Unauthorized Room Access' });
            if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
            return;
          }
          room.hostSocketId = socket.id;
          room.hostUsername = socket.user.username;
        }

        if (role === 'receiver') {
          if (hostId === socket.user.id) {
            socket.emit('room-error', {
              status: 403,
              message: '403 Unauthorized Room Access: host cannot join as guest',
            });
            if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
            return;
          }

          if (roomDoc.isLocked && existingGuestId && existingGuestId !== socket.user.id) {
            socket.emit('room-error', {
              status: 403,
              message: '403 Unauthorized Room Access: room is locked to its paired peers',
            });
            if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
            return;
          }

          if (typeof roomAccessToken !== 'string' || !roomAccessToken.trim()) {
            socket.emit('room-error', {
              status: 403,
              message: '403 Unauthorized Room Access: missing room access token',
            });
            if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
            return;
          }

          const providedHash = hashRoomToken(roomAccessToken);
          if (!safeHashEqual(providedHash, roomDoc.roomTokenHash)) {
            socket.emit('room-error', {
              status: 403,
              message: '403 Unauthorized Room Access: invalid room access token',
            });
            if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
            return;
          }

          if (!roomDoc.isLocked || !existingGuestId) {
            roomDoc.guest = socket.user.id;
            roomDoc.isLocked = true;
            await roomDoc.save();

            // Bind receiver onto the initial batch log if unset
            const initialBatch = await TransferLog.findOne({ parentSessionId: sessionId }).sort({
              createdAt: 1,
            });
            if (initialBatch && !initialBatch.receiver) {
              initialBatch.receiver = socket.user.id;
              await initialBatch.save();
              await emitTransferLogUpdated(io, initialBatch._id);
            }
          }

          room.guestId = socket.user.id;
          room.guestUsername = socket.user.username;
          room.guestSocketId = socket.id;
        }

        const roomSockets = await io.in(sessionId).fetchSockets();
        const distinctOtherUsers = new Set(
          roomSockets
            .filter((s) => s.user?.id && s.user.id !== socket.user.id)
            .map((s) => s.user.id)
        );
        if (distinctOtherUsers.size >= 2) {
          socket.emit('room-error', { status: 403, message: '403 Unauthorized Room Access: room full' });
          if (typeof ack === 'function') ack({ ok: false, status: 403, message: 'Room full' });
          return;
        }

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
              host: { _id: room.hostId, username: room.hostUsername },
              guest: room.guestId ? { _id: room.guestId, username: room.guestUsername } : null,
            }
          : null;

        socket.emit('room-joined', {
          sessionId,
          role,
          transfer: cleanTransfer,
        });

        socket.to(sessionId).emit('peer-joined', {
          sessionId,
          role,
          peer: { id: socket.user.id, username: socket.user.username },
          socketId: socket.id,
        });

        if (typeof ack === 'function') ack({ ok: true, transfer: cleanTransfer });
      } catch {
        socket.emit('room-error', { status: 500, message: 'Failed to join transfer room' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to join room' });
      }
    });

    const handleAccept = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, batchId } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          socket.emit('room-error', { status: 404, message: 'Transfer batch not found' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Batch not found' });
          return;
        }

        if (transfer.sender.toString() === socket.user.id) {
          socket.emit('room-error', { status: 403, message: 'Batch sender cannot accept their own transfer' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Batch sender cannot accept' });
          return;
        }

        if (transfer.status === 'REJECTED' || transfer.status === 'COMPLETED') {
          socket.emit('room-error', {
            status: 400,
            message: `Cannot accept transfer in state ${transfer.status}`,
          });
          if (typeof ack === 'function') ack({ ok: false, message: 'Invalid state' });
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

        await emitTransferLogUpdated(io, updated._id);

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

        // Emit strictly to the batch sender so receiver does not echo-trigger
        emitToPeerOnly(sessionId, auth.targetSocketId, 'peer-accepted', acceptPayload);
        emitToPeerOnly(sessionId, auth.targetSocketId, 'transfer-accepted', acceptPayload);

        if (typeof ack === 'function') {
          ack({ ok: true, batchId: updated.batchId, status: updated.status });
        }
      } catch {
        socket.emit('room-error', { status: 500, message: 'Failed to accept transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to accept' });
      }
    };

    const handleReject = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, batchId, reason } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          socket.emit('room-error', { status: 404, message: 'Transfer batch not found' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Batch not found' });
          return;
        }

        if (transfer.sender.toString() === socket.user.id) {
          socket.emit('room-error', { status: 403, message: 'Batch sender cannot decline their own transfer' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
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

        await emitTransferLogUpdated(io, updated._id);

        emitToPeerOnly(sessionId, auth.targetSocketId, 'transfer-rejected', {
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
        socket.emit('room-error', { status: 500, message: 'Failed to decline transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to decline' });
      }
    };

    const handleCancel = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, batchId, reason } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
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
          await emitTransferLogUpdated(io, transfer._id);
        }

        emitToPeerOnly(sessionId, auth.targetSocketId, 'transfer-cancelled', {
          sessionId,
          batchId: transfer.batchId,
          by: { id: socket.user.id, username: socket.user.username },
          reason: safeReason,
          status: 'CANCELLED',
        });

        if (typeof ack === 'function') ack({ ok: true, batchId: transfer.batchId, status: 'CANCELLED' });
      } catch {
        socket.emit('room-error', { status: 500, message: 'Failed to cancel transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to cancel' });
      }
    };

    const handleNewBatchOffer = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, batchId: clientBatchId, files, channelLabel } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      if (!Array.isArray(files) || files.length === 0 || files.length > 100 || typeof channelLabel !== 'string') {
        if (typeof ack === 'function') ack({ ok: false, message: 'Invalid batch metadata' });
        return;
      }

      try {
        const sanitizedFiles = files.map((f) => ({
          fileName: sanitizeFileName(f.fileName),
          fileSize: Number(f.fileSize),
          mimeType: String(f.mimeType || 'application/octet-stream').slice(0, 120),
          sha256Hash: String(f.sha256Hash || '').toLowerCase(),
        }));

        if (
          sanitizedFiles.some(
            (f) => !Number.isFinite(f.fileSize) || f.fileSize <= 0 || !/^[a-f0-9]{64}$/.test(f.sha256Hash)
          )
        ) {
          if (typeof ack === 'function') ack({ ok: false, message: 'Invalid file integrity metadata' });
          return;
        }

        const totalSize = sanitizedFiles.reduce((acc, f) => acc + f.fileSize, 0);
        const receiverId = auth.isBoundHost ? auth.room.guestId : auth.room.hostId;
        const receiverUsername = auth.isBoundHost ? auth.room.guestUsername : auth.room.hostUsername;

        // If client pre-created the batch via REST POST /api/transfers/:sessionId/batch, reuse it; otherwise create a new TransferLog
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

        await emitTransferLogUpdated(io, batchDoc._id);

        emitToPeerOnly(sessionId, auth.targetSocketId, 'new-batch-offer', {
          sessionId,
          batchId: batchDoc.batchId,
          channelLabel: channelLabel.slice(0, 80),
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
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to announce new batch' });
      }
    };

    const handleOffer = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, sdp } = payload;
      const auth = assertBoundParticipant(sessionId);
      if (!auth || !isValidSdp(sdp)) return;

      const eventPayload = {
        sessionId,
        sdp,
        from: { id: socket.user.id, username: socket.user.username },
      };
      emitToPeerOnly(sessionId, auth.targetSocketId, 'offer', eventPayload);
      emitToPeerOnly(sessionId, auth.targetSocketId, 'webrtc-offer', eventPayload);
    };

    const handleAnswer = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, sdp } = payload;
      const auth = assertBoundParticipant(sessionId);
      if (!auth || !isValidSdp(sdp)) return;

      const eventPayload = {
        sessionId,
        sdp,
        from: { id: socket.user.id, username: socket.user.username },
      };
      emitToPeerOnly(sessionId, auth.targetSocketId, 'answer', eventPayload);
      emitToPeerOnly(sessionId, auth.targetSocketId, 'webrtc-answer', eventPayload);
    };

    const handleIceCandidate = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, candidate } = payload;
      const auth = assertBoundParticipant(sessionId);
      if (!auth || !isValidCandidate(candidate)) return;

      const eventPayload = {
        sessionId,
        candidate,
        from: { id: socket.user.id, username: socket.user.username },
      };
      emitToPeerOnly(sessionId, auth.targetSocketId, 'ice-candidate', eventPayload);
      emitToPeerOnly(sessionId, auth.targetSocketId, 'webrtc-ice-candidate', eventPayload);
    };

    const handleAcknowledge = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, batchId, verified = true } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      if (typeof verified !== 'boolean') {
        socket.emit('room-error', { status: 400, message: 'Invalid acknowledgment payload' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Invalid payload' });
        return;
      }

      try {
        const transfer = await findTargetBatch(sessionId, batchId || auth.room.activeBatch?.batchId);
        if (!transfer) {
          socket.emit('room-error', { status: 404, message: 'Transfer batch not found' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Batch not found' });
          return;
        }

        // Only the batch receiver can acknowledge receipt
        if (transfer.sender.toString() === socket.user.id) {
          socket.emit('room-error', {
            status: 403,
            message: 'Batch sender cannot acknowledge receipt of their own transfer',
          });
          if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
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

        await emitTransferLogUpdated(io, updated._id);

        // Emit peer-targeted ACK to the batch sender (and return ack callback to receiver)
        emitToPeerOnly(sessionId, auth.targetSocketId, 'transfer-acknowledged', {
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
        socket.emit('room-error', { status: 500, message: 'Failed to log transfer acknowledgment' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to acknowledge' });
      }
    };

    socket.on('accept-transfer', handleAccept);
    socket.on('transfer-accept', handleAccept);

    socket.on('reject-transfer', handleReject);
    socket.on('transfer-reject', handleReject);

    socket.on('cancel-transfer', handleCancel);
    socket.on('new-batch-offer', handleNewBatchOffer);

    socket.on('offer', handleOffer);
    socket.on('webrtc-offer', handleOffer);

    socket.on('answer', handleAnswer);
    socket.on('webrtc-answer', handleAnswer);

    socket.on('ice-candidate', handleIceCandidate);
    socket.on('webrtc-ice-candidate', handleIceCandidate);

    socket.on('transfer-ack', handleAcknowledge);
    socket.on('transfer-acknowledged', handleAcknowledge);

    socket.on('transfer-failed', async (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, batchId, reason } = payload;
      const auth = assertBoundParticipant(sessionId);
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
          await emitTransferLogUpdated(io, transfer._id);
        }

        const safeReason =
          typeof reason === 'string' && reason.trim()
            ? reason.trim().slice(0, 200)
            : 'Peer connection failed';

        emitToPeerOnly(sessionId, auth.targetSocketId, 'transfer-failed', {
          sessionId,
          batchId: transfer.batchId,
          reason: safeReason,
          status: 'FAILED',
        });
      } catch {
        socket.emit('room-error', { status: 500, message: 'Failed to update transfer status' });
      }
    });

    socket.on('leave-room', async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, batchId } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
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
        if (transfer && transfer.status === 'IN_PROGRESS') {
          transfer.status = 'CANCELLED';
          await transfer.save();
          await emitTransferLogUpdated(io, transfer._id);
        }

        emitToPeerOnly(sessionId, auth.targetSocketId, 'room-closed', {
          sessionId,
          by: { id: socket.user.id, username: socket.user.username },
          reason: `@${socket.user.username} left the room`,
        });

        if (typeof ack === 'function') ack({ ok: true });
      } catch {
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to leave room' });
      }
    });

    socket.on('disconnect', async () => {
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
        if (transfer && transfer.status === 'IN_PROGRESS') {
          transfer.status = 'FAILED';
          await transfer.save();
          await emitTransferLogUpdated(io, transfer._id);

          emitToPeerOnly(sessionId, targetSocketId, 'transfer-failed', {
            sessionId,
            batchId: transfer.batchId,
            reason: 'Peer disconnected before transfer completed',
            status: 'FAILED',
          });
        }
      } catch {
        // Ignore DB cleanup errors on socket teardown
      }

      emitToPeerOnly(sessionId, targetSocketId, 'peer-disconnected', {
        sessionId,
        user: { id: socket.user.id, username: socket.user.username },
        socketId: socket.id,
      });
    });
  });
};

export default registerSignalingHandler;
