import User from '../models/User.js';
import TransferLog from '../models/TransferLog.js';
import { verifyToken } from '../middlewares/authMiddleware.js';

const registerSignalingHandler = (io) => {
  // Authenticate every Socket.IO handshake via JWT before allowing room access
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) {
        return next(new Error('Authentication error: token is required'));
      }

      const decoded = verifyToken(token);
      const user = await User.findById(decoded.id).select('_id username email');
      if (!user) {
        return next(new Error('Authentication error: user not found'));
      }

      socket.user = {
        id: user._id.toString(),
        username: user.username,
        email: user.email,
      };
      return next();
    } catch (error) {
      return next(new Error('Authentication error: invalid or expired token'));
    }
  });

  io.on('connection', (socket) => {
    socket.on('join-room', async ({ sessionId, role }) => {
      try {
        if (!sessionId) {
          socket.emit('room-error', { message: 'Missing transfer sessionId' });
          return;
        }

        const transfer = await TransferLog.findOne({ sessionId })
          .populate('sender', 'username email')
          .populate('receiver', 'username email');

        if (!transfer) {
          socket.emit('room-error', { message: 'Transfer session does not exist' });
          return;
        }

        socket.join(sessionId);
        socket.data.sessionId = sessionId;
        socket.data.role = role;

        // Record receiver user when another account joins as receiver
        if (
          role === 'receiver' &&
          !transfer.receiver &&
          transfer.sender._id.toString() !== socket.user.id
        ) {
          transfer.receiver = socket.user.id;
          await transfer.save();
          await transfer.populate('receiver', 'username email');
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
          peer: socket.user,
          socketId: socket.id,
        });
      } catch (error) {
        socket.emit('room-error', { message: 'Failed to join transfer room' });
      }
    });

    socket.on('transfer-accept', async ({ sessionId }) => {
      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) {
          socket.emit('room-error', { message: 'Transfer session not found' });
          return;
        }

        if (transfer.status === 'REJECTED' || transfer.status === 'COMPLETED') {
          socket.emit('room-error', {
            message: `Cannot accept transfer in state ${transfer.status}`,
          });
          return;
        }

        if (!transfer.receiver && transfer.sender.toString() !== socket.user.id) {
          transfer.receiver = socket.user.id;
        }
        transfer.status = 'IN_PROGRESS';
        await transfer.save();

        io.to(sessionId).emit('transfer-accepted', {
          sessionId,
          receiver: socket.user,
          status: transfer.status,
        });
      } catch (error) {
        socket.emit('room-error', { message: 'Failed to accept transfer' });
      }
    });

    socket.on('transfer-reject', async ({ sessionId, reason }) => {
      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) {
          socket.emit('room-error', { message: 'Transfer session not found' });
          return;
        }

        if (!transfer.receiver && transfer.sender.toString() !== socket.user.id) {
          transfer.receiver = socket.user.id;
        }
        transfer.status = 'REJECTED';
        await transfer.save();

        io.to(sessionId).emit('transfer-rejected', {
          sessionId,
          receiver: socket.user,
          reason: reason || 'Declined by receiver',
          status: transfer.status,
        });
      } catch (error) {
        socket.emit('room-error', { message: 'Failed to reject transfer' });
      }
    });

    // Forward WebRTC SDP offer/answer and ICE candidates strictly to peers in the room
    socket.on('webrtc-offer', ({ sessionId, sdp }) => {
      if (!sessionId || !sdp) return;
      socket.to(sessionId).emit('webrtc-offer', {
        sessionId,
        sdp,
        from: socket.user,
      });
    });

    socket.on('webrtc-answer', ({ sessionId, sdp }) => {
      if (!sessionId || !sdp) return;
      socket.to(sessionId).emit('webrtc-answer', {
        sessionId,
        sdp,
        from: socket.user,
      });
    });

    socket.on('webrtc-ice-candidate', ({ sessionId, candidate }) => {
      if (!sessionId || !candidate) return;
      socket.to(sessionId).emit('webrtc-ice-candidate', {
        sessionId,
        candidate,
        from: socket.user,
      });
    });

    // Final receipt acknowledgment logged to MongoDB once SHA-256 verification completes
    socket.on('transfer-ack', async ({ sessionId, verified = true }) => {
      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (!transfer) {
          socket.emit('room-error', { message: 'Transfer session not found' });
          return;
        }

        const now = new Date();
        transfer.status = verified ? 'COMPLETED' : 'FAILED';
        transfer.acknowledgedAt = now;
        if (verified) {
          transfer.completedAt = now;
        }
        await transfer.save();

        io.to(sessionId).emit('transfer-acknowledged', {
          sessionId,
          status: transfer.status,
          verified,
          acknowledgedAt: transfer.acknowledgedAt,
          by: socket.user,
        });
      } catch (error) {
        socket.emit('room-error', { message: 'Failed to log transfer acknowledgment' });
      }
    });

    socket.on('transfer-failed', async ({ sessionId, reason }) => {
      try {
        const transfer = await TransferLog.findOne({ sessionId });
        if (transfer && transfer.status !== 'COMPLETED') {
          transfer.status = 'FAILED';
          await transfer.save();
        }

        io.to(sessionId).emit('transfer-failed', {
          sessionId,
          reason: reason || 'Peer connection failed',
          status: 'FAILED',
        });
      } catch (error) {
        socket.emit('room-error', { message: 'Failed to update transfer status' });
      }
    });

    socket.on('disconnect', () => {
      const { sessionId, role } = socket.data || {};
      if (sessionId) {
        socket.to(sessionId).emit('peer-disconnected', {
          sessionId,
          role,
          user: socket.user,
          socketId: socket.id,
        });
      }
    });
  });
};

export default registerSignalingHandler;
