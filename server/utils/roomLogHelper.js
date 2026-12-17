import RoomLog from '../models/RoomLog.js';

export const populateRoomLog = (query) =>
  query
    .select('-__v')
    .populate('host', 'username')
    .populate('guest', 'username')
    .populate('batches.sender', 'username')
    .populate('batches.receiver', 'username');

export const emitRoomLogUpdated = async (io, roomId) => {
  if (!io || !roomId) return null;

  const populated = await populateRoomLog(RoomLog.findOne({ roomId }));
  if (!populated) return null;

  const hostId = populated.host?._id?.toString() || populated.host?.toString();
  const guestId = populated.guest?._id?.toString() || populated.guest?.toString();

  if (hostId) {
    io.to(`user:${hostId}`).emit('room-log-updated', { roomLog: populated });
  }
  if (guestId && guestId !== hostId) {
    io.to(`user:${guestId}`).emit('room-log-updated', { roomLog: populated });
  }

  return populated;
};

export const markRoomActive = async (io, { roomId, guestId, connectionMode }) => {
  const updates = {
    status: 'ACTIVE',
    lastActivityAt: new Date(),
  };
  if (guestId) {
    updates.guest = guestId;
  }
  if (connectionMode) {
    updates.connectionMode = connectionMode;
  }

  await RoomLog.findOneAndUpdate({ roomId }, { $set: updates }, { new: true });
  return emitRoomLogUpdated(io, roomId);
};

export const recordRoomBatchOutcome = async (
  io,
  { roomId, batchId, senderId, receiverId, fileCount, totalBytes, status }
) => {
  if (!roomId || !batchId) return null;

  const terminalStatuses = new Set(['COMPLETED', 'CANCELLED', 'REJECTED', 'FAILED']);
  if (!terminalStatuses.has(status)) return null;

  const roomLog = await RoomLog.findOne({ roomId });
  if (!roomLog) return null;

  const alreadyRecorded = roomLog.batches.some((b) => b.batchId === batchId);
  if (alreadyRecorded) {
    // Idempotent: do not double-count if socket + REST fallback both fire
    return emitRoomLogUpdated(io, roomId);
  }

  const inc = { totalBatches: 1 };
  if (status === 'COMPLETED') {
    inc.totalFiles = Number(fileCount || 0);
    inc.totalBytes = Number(totalBytes || 0);
  }

  const setUpdates = {
    lastActivityAt: new Date(),
  };
  if (roomLog.status === 'WAITING') {
    setUpdates.status = 'ACTIVE';
  }
  if (receiverId && !roomLog.guest) {
    setUpdates.guest = receiverId;
  }

  await RoomLog.findOneAndUpdate(
    { roomId, 'batches.batchId': { $ne: batchId } },
    {
      $push: {
        batches: {
          batchId,
          sender: senderId,
          receiver: receiverId || null,
          fileCount: Number(fileCount || 0),
          totalBytes: Number(totalBytes || 0),
          status,
          completedAt: new Date(),
        },
      },
      $inc: inc,
      $set: setUpdates,
    }
  );

  return emitRoomLogUpdated(io, roomId);
};

export const markRoomClosed = async (io, roomId) => {
  if (!roomId) return null;
  const now = new Date();

  const existing = await RoomLog.findOne({ roomId });
  if (!existing) return null;

  if (existing.status === 'CLOSED') {
    return emitRoomLogUpdated(io, roomId);
  }

  const nextStatus =
    existing.totalBatches === 0 && !existing.guest ? 'CANCELLED' : 'CLOSED';

  await RoomLog.findOneAndUpdate(
    { roomId },
    {
      $set: {
        status: nextStatus,
        closedAt: now,
        lastActivityAt: now,
      },
    }
  );

  return emitRoomLogUpdated(io, roomId);
};
