import User from '../models/User.js';
import TransferLog from '../models/TransferLog.js';
import { verifyToken } from '../middlewares/authMiddleware.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_ROLES = new Set(['sender', 'receiver']);
const SOCKET_WINDOW_MS = 10_000;
const SOCKET_MAX_EVENTS_PER_WINDOW = 80;

const isValidSessionId = (id) => typeof id === 'string' && UUID_REGEX.test(id);

const isValidSdp = (sdp) =>
  Boolean(
    sdp &&
      typeof sdp === 'object' &&
      !Array.isArray(sdp) &&
      (sdp.type === 'offer' || sdp.type === 'answer') &&
      typeof sdp.sdp === 'string' &&
      sdp.sdp.length > 0 &&
      sdp.sdp.length <= 32768
  );

const isValidCandidate = (candidate) =>
  Boolean(
    candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      typeof candidate.candidate === 'string' &&
      candidate.candidate.length <= 2048
  );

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
    // Join personal user room so Transfer Logs sync automatically across open tabs
    socket.join(`user:${socket.user.id}`);

    const guardPayload = (payload, ack) => {
      if (!checkSocketRateLimit(socket)) {
        socket.emit('room-error', { message: 'Signaling rate limit exceeded. Slow down.' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Rate limit exceeded' });
        return false;
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        socket.emit('room-error', { message: 'Invalid signaling payload' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Invalid payload' });
        return false;
      }
      return true;
    };

    socket.on('join-room', async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, role } = payload;

      try {
        if (!isValidSessionId(sessionId) || !VALID_ROLES.has(role)) {
          socket.emit('room-error', { message: 'Invalid transfer sessionId or role' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Invalid sessionId or role' });
          return;
        }

        const transfer = await TransferLog.findOne({ sessionId })
          .select('-__v')
          .populate('sender', 'username')
          .populate('receiver', 'username');

        if (!transfer) {
          socket.emit('room-error', { message: 'Transfer session does not exist' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Session not found' });
          return;
        }

        const senderId = transfer.sender?._id?.toString();
        const existingReceiverId = transfer.receiver?._id?.toString();

        if (role === 'sender' && senderId !== socket.user.id) {
          socket.emit('room-error', { message: 'Unauthorized sender for this session' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
          return;
        }

        if (role === 'receiver') {
          if (senderId === socket.user.id) {
            socket.emit('room-error', {
              message: 'You cannot receive your own transfer session on the same account',
            });
            if (typeof ack === 'function') ack({ ok: false, message: 'Sender cannot act as receiver' });
            return;
          }

          if (existingReceiverId && existingReceiverId !== socket.user.id) {
            socket.emit('room-error', {
              message: 'This transfer session is already claimed by another receiver',
            });
            if (typeof ack === 'function') ack({ ok: false, message: 'Session already claimed' });
            return;
          }
        }

        // Enforce strict maximum of 2 distinct peers per signaling room
        const roomSockets = await io.in(sessionId).fetchSockets();
        const otherSockets = roomSockets.filter((s) => s.id !== socket.id);
        if (otherSockets.length >= 2) {
          socket.emit('room-error', { message: 'Transfer room is full (maximum 2 peers)' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Room full' });
          return;
        }

        socket.join(sessionId);
        socket.data.sessionId = sessionId;
        socket.data.role = role;

        if (role === 'receiver' && !existingReceiverId) {
          transfer.receiver = socket.user.id;
          await transfer.save();
          await transfer.populate('receiver', 'username');
          await emitTransferLogUpdated(io, transfer._id);
        }

        socket.emit('room-joined', {
          sessionId,
          role,
          transfer: {
            sessionId: transfer.sessionId,
            sender: transfer.sender,
            receiver: transfer.receiver,
            files: transfer.files,
            totalSize: transfer.totalSize,
            status: transfer.status,
          },
        });

        socket.to(sessionId).emit('peer-joined', {
          sessionId,
          role,
          peer: { id: socket.user.id, username: socket.user.username },
          socketId: socket.id,
        });

        if (typeof ack === 'function') ack({ ok: true });
      } catch {
        socket.emit('room-error', { message: 'Failed to join transfer room' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to join room' });
      }
    });

    const handleAccept = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId } = payload;

      try {
        if (!isValidSessionId(sessionId) || socket.data.sessionId !== sessionId) {
          socket.emit('room-error', { message: 'Join the transfer room before accepting' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized room action' });
          return;
        }

        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) {
          socket.emit('room-error', { message: 'Transfer session not found' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Session not found' });
          return;
        }

        if (transfer.sender.toString() === socket.user.id) {
          socket.emit('room-error', { message: 'Sender cannot accept their own transfer session' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Sender cannot accept' });
          return;
        }

        if (transfer.receiver && transfer.receiver.toString() !== socket.user.id) {
          socket.emit('room-error', { message: 'Not authorized to accept this transfer' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
          return;
        }

        if (transfer.status === 'REJECTED' || transfer.status === 'COMPLETED') {
          socket.emit('room-error', {
            message: `Cannot accept transfer in state ${transfer.status}`,
          });
          if (typeof ack === 'function') ack({ ok: false, message: 'Invalid state' });
          return;
        }

        const updated = await TransferLog.findOneAndUpdate(
          { sessionId },
          { $set: { receiver: socket.user.id, status: 'IN_PROGRESS' } },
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
        socket.emit('room-error', { message: 'Failed to accept transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to accept' });
      }
    };

    const handleReject = async (payload, ack) => {
      if (!guardPayload(payload, ack)) return;
      const { sessionId, reason } = payload;

      try {
        if (!isValidSessionId(sessionId) || socket.data.sessionId !== sessionId) {
          socket.emit('room-error', { message: 'Join the transfer room before declining' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized room action' });
          return;
        }

        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) {
          socket.emit('room-error', { message: 'Transfer session not found' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Session not found' });
          return;
        }

        if (transfer.sender.toString() === socket.user.id) {
          socket.emit('room-error', { message: 'Sender cannot decline their own transfer' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
          return;
        }

        if (transfer.receiver && transfer.receiver.toString() !== socket.user.id) {
          socket.emit('room-error', { message: 'Not authorized to decline this transfer' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Unauthorized' });
          return;
        }

        const safeReason =
          typeof reason === 'string' && reason.trim()
            ? reason.trim().slice(0, 200)
            : 'Declined by receiver';

        const updated = await TransferLog.findOneAndUpdate(
          { sessionId },
          { $set: { receiver: socket.user.id, status: 'REJECTED' } },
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
        socket.emit('room-error', { message: 'Failed to decline transfer' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to decline' });
      }
    };

    const handleOffer = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, sdp } = payload;
      if (!isValidSessionId(sessionId) || socket.data.sessionId !== sessionId || !isValidSdp(sdp)) {
        return;
      }
      const eventPayload = { sessionId, sdp, from: { id: socket.user.id, username: socket.user.username } };
      socket.to(sessionId).emit('offer', eventPayload);
      socket.to(sessionId).emit('webrtc-offer', eventPayload);
    };

    const handleAnswer = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, sdp } = payload;
      if (!isValidSessionId(sessionId) || socket.data.sessionId !== sessionId || !isValidSdp(sdp)) {
        return;
      }
      const eventPayload = { sessionId, sdp, from: { id: socket.user.id, username: socket.user.username } };
      socket.to(sessionId).emit('answer', eventPayload);
      socket.to(sessionId).emit('webrtc-answer', eventPayload);
    };

    const handleIceCandidate = (payload) => {
      if (!guardPayload(payload)) return;
      const { sessionId, candidate } = payload;
      if (
        !isValidSessionId(sessionId) ||
        socket.data.sessionId !== sessionId ||
        !isValidCandidate(candidate)
      ) {
        return;
      }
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

      try {
        if (
          !isValidSessionId(sessionId) ||
          socket.data.sessionId !== sessionId ||
          typeof verified !== 'boolean'
        ) {
          socket.emit('room-error', { message: 'Invalid acknowledgment payload' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Invalid payload' });
          return;
        }

        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) {
          socket.emit('room-error', { message: 'Transfer session not found' });
          if (typeof ack === 'function') ack({ ok: false, message: 'Session not found' });
          return;
        }

        if (transfer.sender.toString() === socket.user.id) {
          socket.emit('room-error', {
            message: 'Sender cannot acknowledge receipt of their own transfer',
          });
          if (typeof ack === 'function') ack({ ok: false, message: 'Sender cannot acknowledge' });
          return;
        }

        if (transfer.receiver && transfer.receiver.toString() !== socket.user.id) {
          socket.emit('room-error', { message: 'Unauthorized acknowledgment attempt' });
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
        socket.emit('room-error', { message: 'Failed to log transfer acknowledgment' });
        if (typeof ack === 'function') ack({ ok: false, message: 'Failed to acknowledge' });
      }
    };

    // Register canonical and legacy-compatible event names
    socket.on('accept-transfer', handleAccept);
    socket.on('transfer-accept', handleAccept);

    socket.on('reject-transfer', handleReject);
    socket.on('transfer-reject', handleReject);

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
      if (!isValidSessionId(sessionId) || socket.data.sessionId !== sessionId) return;

      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) return;

        const isSender = transfer.sender.toString() === socket.user.id;
        const isReceiver = transfer.receiver?.toString() === socket.user.id;
        if (!isSender && !isReceiver) return;

        if (transfer.status !== 'COMPLETED' && transfer.status !== 'REJECTED') {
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
        socket.emit('room-error', { message: 'Failed to update transfer status' });
      }
    });

    socket.on('disconnect', async () => {
      const { sessionId, role } = socket.data || {};
      if (!sessionId || !isValidSessionId(sessionId)) return;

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
