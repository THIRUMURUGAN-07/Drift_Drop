import crypto from 'crypto';
import User from '../models/User.js';
import TransferLog from '../models/TransferLog.js';
import { verifyToken } from '../middlewares/authMiddleware.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_ROLES = new Set(['sender', 'receiver']);
const SOCKET_WINDOW_MS = 10_000;
const SOCKET_MAX_EVENTS_PER_WINDOW = 100;

const isValidSessionId = (id) => typeof id === 'string' && UUID_REGEX.test(id);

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
  // In-memory strict binding of active socketIds and userIds per locked room
  const activeRooms = new Map();

  // Authenticate every Socket.IO handshake via pinned HS256 JWT verification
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

    /**
     * Strict 3rd-party anti-interruption guard: verifies BOTH socket.user.id AND socket.id
     * match one of the two bound room participants.
     */
    const assertBoundParticipant = (sessionId, ack) => {
      if (!isValidSessionId(sessionId) || socket.data.sessionId !== sessionId) {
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

      const isBoundSender =
        socket.user.id === room.senderId && socket.id === room.senderSocketId;
      const isBoundReceiver =
        room.receiverId &&
        socket.user.id === room.receiverId &&
        socket.id === room.receiverSocketId;

      if (!isBoundSender && !isBoundReceiver) {
        socket.emit('room-error', { status: 403, message: '403 Unauthorized Room Access' });
        if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
        return null;
      }

      return { room, isBoundSender, isBoundReceiver };
    };

    socket.on('join-room', async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, role, roomAccessToken } = payload;

      try {
        if (!isValidSessionId(sessionId) || !VALID_ROLES.has(role)) {
          socket.emit('room-error', { status: 400, message: 'Invalid transfer sessionId or role' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Invalid sessionId or role' });
          return;
        }

        const transfer = await TransferLog.findOne({ sessionId })
          .select('+roomTokenHash -__v')
          .populate('sender', 'username')
          .populate('receiver', 'username');

        if (!transfer) {
          socket.emit('room-error', { status: 404, message: 'Transfer session does not exist' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Session not found' });
          return;
        }

        const senderId = transfer.sender?._id?.toString();
        const existingReceiverId = transfer.receiver?._id?.toString();

        let room = activeRooms.get(sessionId);
        if (!room) {
          room = {
            senderId,
            senderSocketId: null,
            receiverId: existingReceiverId || null,
            receiverSocketId: null,
            batchSenderId: transfer.batchSender?.toString() || senderId,
          };
          activeRooms.set(sessionId, room);
        }

        if (role === 'sender') {
          if (senderId !== socket.user.id) {
            socket.emit('room-error', { status: 403, message: '403 Unauthorized Room Access' });
            if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
            return;
          }
          room.senderSocketId = socket.id;
        }

        if (role === 'receiver') {
          if (senderId === socket.user.id) {
            socket.emit('room-error', {
              status: 403,
              message: '403 Unauthorized Room Access: sender cannot join as receiver',
            });
            if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
            return;
          }

          if (transfer.isLocked && existingReceiverId && existingReceiverId !== socket.user.id) {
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
          if (!safeHashEqual(providedHash, transfer.roomTokenHash)) {
            socket.emit('room-error', {
              status: 403,
              message: '403 Unauthorized Room Access: invalid room access token',
            });
            if (typeof ack === 'function') ack({ ok: false, status: 403, message: '403 Unauthorized Room Access' });
            return;
          }

          // Bind receiver permanently and lock the room against any 3rd user
          if (!transfer.isLocked || !existingReceiverId) {
            transfer.receiver = socket.user.id;
            transfer.isLocked = true;
            await transfer.save();
            await transfer.populate('receiver', 'username');
            await emitTransferLogUpdated(io, transfer._id);
          }

          room.receiverId = socket.user.id;
          room.receiverSocketId = socket.id;
        }

        // Enforce strict max 2 peers in the Socket.IO room
        const roomSockets = await io.in(sessionId).fetchSockets();
        const otherPeerSockets = roomSockets.filter(
          (s) => s.id !== socket.id && s.user?.id !== socket.user.id
        );
        if (otherPeerSockets.length >= 2) {
          socket.emit('room-error', { status: 403, message: '403 Unauthorized Room Access: room full' });
          if (typeof ack === 'function') ack({ ok: false, status: 403, message: 'Room full' });
          return;
        }

        socket.join(sessionId);
        socket.data.sessionId = sessionId;
        socket.data.role = role;

        const cleanTransfer = {
          sessionId: transfer.sessionId,
          sender: transfer.sender,
          receiver: transfer.receiver,
          isLocked: transfer.isLocked,
          files: transfer.files,
          totalSize: transfer.totalSize,
          status: transfer.status,
        };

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
      const { sessionId } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      if (socket.user.id === auth.room.batchSenderId) {
        socket.emit('room-error', {
          status: 403,
          message: 'Batch sender cannot acknowledge receipt of their own transfer',
        });
        if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
        return;
      }

      if (socket.user.id === auth.room.batchSenderId) {
        socket.emit('room-error', { status: 403, message: 'Batch sender cannot accept their own transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Batch sender cannot accept' });
        return;
      }

      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) {
          socket.emit('room-error', { status: 404, message: 'Transfer session not found' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Session not found' });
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

        const updated = await TransferLog.findOneAndUpdate(
          { sessionId },
          { $set: { status: 'IN_PROGRESS' } },
          { new: true }
        );

        await emitTransferLogUpdated(io, updated._id);

        io.to(sessionId).emit('transfer-accepted', {
          sessionId,
          receiver: { id: socket.user.id, username: socket.user.username },
          status: updated.status,
        });

        if (typeof ack === 'function') ack({ ok: true, status: updated.status });
      } catch {
        socket.emit('room-error', { status: 500, message: 'Failed to accept transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to accept' });
      }
    };

    const handleReject = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, reason } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      if (socket.user.id === auth.room.batchSenderId) {
        socket.emit('room-error', {
          status: 403,
          message: 'Batch sender cannot acknowledge receipt of their own transfer',
        });
        if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
        return;
      }

      if (socket.user.id === auth.room.batchSenderId) {
        socket.emit('room-error', { status: 403, message: 'Batch sender cannot decline their own transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
        return;
      }

      try {
        const safeReason =
          typeof reason === 'string' && reason.trim()
            ? reason.trim().slice(0, 200)
            : 'Declined by receiver';

        const updated = await TransferLog.findOneAndUpdate(
          { sessionId },
          { $set: { status: 'REJECTED' } },
          { new: true }
        );

        await emitTransferLogUpdated(io, updated._id);

        io.to(sessionId).emit('transfer-rejected', {
          sessionId,
          receiver: { id: socket.user.id, username: socket.user.username },
          reason: safeReason,
          status: updated.status,
        });

        if (typeof ack === 'function') ack({ ok: true, status: updated.status });
      } catch {
        socket.emit('room-error', { status: 500, message: 'Failed to decline transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to decline' });
      }
    };

    const handleCancel = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, reason } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      if (socket.user.id === auth.room.batchSenderId) {
        socket.emit('room-error', {
          status: 403,
          message: 'Batch sender cannot acknowledge receipt of their own transfer',
        });
        if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
        return;
      }

      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) return;

        const safeReason =
          typeof reason === 'string' && reason.trim()
            ? reason.trim().slice(0, 200)
            : `Cancelled by @${socket.user.username}`;

        if (transfer.status !== 'COMPLETED' && transfer.status !== 'REJECTED') {
          transfer.status = 'CANCELLED';
          await transfer.save();
          await emitTransferLogUpdated(io, transfer._id);
        }

        io.to(sessionId).emit('transfer-cancelled', {
          sessionId,
          by: { id: socket.user.id, username: socket.user.username },
          reason: safeReason,
          status: 'CANCELLED',
        });

        if (typeof ack === 'function') ack({ ok: true, status: 'CANCELLED' });
      } catch {
        socket.emit('room-error', { status: 500, message: 'Failed to cancel transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to cancel' });
      }
    };

    const handleNewBatchOffer = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, batchId, files, channelLabel } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      if (socket.user.id === auth.room.batchSenderId) {
        socket.emit('room-error', {
          status: 403,
          message: 'Batch sender cannot acknowledge receipt of their own transfer',
        });
        if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
        return;
      }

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

        auth.room.batchSenderId = socket.user.id;

        const updated = await TransferLog.findOneAndUpdate(
          { sessionId },
          {
            $set: {
              batchSender: socket.user.id,
              files: sanitizedFiles,
              totalSize,
              status: 'IN_PROGRESS',
            },
          },
          { new: true }
        );

        await emitTransferLogUpdated(io, updated._id);

        socket.to(sessionId).emit('new-batch-offer', {
          sessionId,
          batchId: String(batchId || Date.now()),
          channelLabel: channelLabel.slice(0, 80),
          files: sanitizedFiles,
          totalSize,
          from: { id: socket.user.id, username: socket.user.username },
        });

        if (typeof ack === 'function') ack({ ok: true });
      } catch {
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to announce new batch' });
      }
    };

    const handleOffer = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, sdp } = payload;
      if (!assertBoundParticipant(sessionId) || !isValidSdp(sdp)) return;

      const eventPayload = {
        sessionId,
        sdp,
        from: { id: socket.user.id, username: socket.user.username },
      };
      socket.to(sessionId).emit('offer', eventPayload);
      socket.to(sessionId).emit('webrtc-offer', eventPayload);
    };

    const handleAnswer = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, sdp } = payload;
      if (!assertBoundParticipant(sessionId) || !isValidSdp(sdp)) return;

      const eventPayload = {
        sessionId,
        sdp,
        from: { id: socket.user.id, username: socket.user.username },
      };
      socket.to(sessionId).emit('answer', eventPayload);
      socket.to(sessionId).emit('webrtc-answer', eventPayload);
    };

    const handleIceCandidate = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, candidate } = payload;
      if (!assertBoundParticipant(sessionId) || !isValidCandidate(candidate)) return;

      const eventPayload = {
        sessionId,
        candidate,
        from: { id: socket.user.id, username: socket.user.username },
      };
      socket.to(sessionId).emit('ice-candidate', eventPayload);
      socket.to(sessionId).emit('webrtc-ice-candidate', eventPayload);
    };

    const handleAcknowledge = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, verified = true } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      if (socket.user.id === auth.room.batchSenderId) {
        socket.emit('room-error', {
          status: 403,
          message: 'Batch sender cannot acknowledge receipt of their own transfer',
        });
        if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
        return;
      }

      if (typeof verified !== 'boolean') {
        socket.emit('room-error', { status: 400, message: 'Invalid acknowledgment payload' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Invalid payload' });
        return;
      }

      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) {
          socket.emit('room-error', { status: 404, message: 'Transfer session not found' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Session not found' });
          return;
        }

        const now = new Date();
        const nextStatus = verified ? 'COMPLETED' : 'FAILED';
        const updateDoc = {
          status: nextStatus,
          acknowledgedAt: now,
        };
        if (verified) {
          updateDoc.completedAt = now;
        }

        const updated = await TransferLog.findOneAndUpdate(
          { sessionId },
          { $set: updateDoc },
          { new: true }
        );

        await emitTransferLogUpdated(io, updated._id);

        io.to(sessionId).emit('transfer-acknowledged', {
          sessionId,
          status: updated.status,
          verified,
          acknowledgedAt: updated.acknowledgedAt,
          by: { id: socket.user.id, username: socket.user.username },
        });

        if (typeof ack === 'function') ack({ ok: true, status: updated.status });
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
      const { sessionId, reason } = payload;
      if (!assertBoundParticipant(sessionId)) return;

      try {
        const transfer = await TransferLog.findOne({ sessionId });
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

        io.to(sessionId).emit('transfer-failed', {
          sessionId,
          reason: safeReason,
          status: 'FAILED',
        });
      } catch {
        socket.emit('room-error', { status: 500, message: 'Failed to update transfer status' });
      }
    });

    socket.on('leave-room', async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId } = payload;

      const auth = assertBoundParticipant(sessionId, ack);
      if (!auth) return;

      try {
        if (auth.room.senderSocketId === socket.id) auth.room.senderSocketId = null;
        if (auth.room.receiverSocketId === socket.id) auth.room.receiverSocketId = null;

        socket.leave(sessionId);
        socket.data.sessionId = null;
        socket.data.role = null;

        const transfer = await TransferLog.findOne({ sessionId });
        if (transfer && transfer.status === 'IN_PROGRESS') {
          transfer.status = 'CANCELLED';
          await transfer.save();
          await emitTransferLogUpdated(io, transfer._id);
        }

        socket.to(sessionId).emit('room-closed', {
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
      const { sessionId, role } = socket.data || {};
      if (!sessionId || !isValidSessionId(sessionId)) return;

      const room = activeRooms.get(sessionId);
      if (room) {
        if (room.senderSocketId === socket.id) room.senderSocketId = null;
        if (room.receiverSocketId === socket.id) room.receiverSocketId = null;
      }

      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (transfer && transfer.status === 'IN_PROGRESS') {
          transfer.status = 'FAILED';
          await transfer.save();
          await emitTransferLogUpdated(io, transfer._id);

          socket.to(sessionId).emit('transfer-failed', {
            sessionId,
            reason: 'Peer disconnected before transfer completed',
            status: 'FAILED',
          });
        }
      } catch {
        // Ignore DB cleanup errors on socket teardown
      }

      socket.to(sessionId).emit('peer-disconnected', {
        sessionId,
        role,
        user: { id: socket.user.id, username: socket.user.username },
        socketId: socket.id,
      });
    });
  });
};

export default registerSignalingHandler;
