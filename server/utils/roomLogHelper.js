import RoomLog from '../models/RoomLog.js';
import TransferLog from '../models/TransferLog.js';

export const populateRoomLog = (query) =>
  query
    .select('-__v')
    .populate('host', 'username')
    .populate('guest', 'username')
    .populate('batches.sender', 'username')
    .populate('batches.receiver', 'username');

export const pruneRoomLogIfEligible = async (roomLog) => {
  if (!roomLog) return false;
  if (roomLog.status === 'WAITING' || roomLog.status === 'ACTIVE') {
    return false;
  }
  const participants = [roomLog.host?.toString(), roomLog.guest?.toString()].filter(Boolean);
  const deletedSet = new Set((roomLog.deletedBy || []).map((id) => id.toString()));
  if (participants.length > 0 && participants.every((pId) => deletedSet.has(pId))) {
    await RoomLog.deleteOne({ _id: roomLog._id });
    await TransferLog.deleteMany({ parentSessionId: roomLog.roomId });
    return true;
  }
  return false;
};

export const emitRoomLogUpdated = async (io, roomId) => {
  if (!io || !roomId) return null;

  const populated = await populateRoomLog(RoomLog.findOne({ roomId }));
  if (!populated) return null;

  const hostId = populated.host?._id?.toString() || populated.host?.toString();
  const guestId = populated.guest?._id?.toString() || populated.guest?.toString();
  const deletedSet = new Set((populated.deletedBy || []).map((id) => id.toString()));

  // Strip private deletedBy array before broadcasting to participants
  const publicPayload = populated.toObject();
  delete publicPayload.deletedBy;

  if (hostId && !deletedSet.has(hostId)) {
    io.to(`user:${hostId}`).emit('room-log-updated', { roomLog: publicPayload });
  }
  if (guestId && guestId !== hostId && !deletedSet.has(guestId)) {
    io.to(`user:${guestId}`).emit('room-log-updated', { roomLog: publicPayload });
  }

  return publicPayload;
};

export const emitRoomLogDeleted = (io, userId, payload) => {
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit('room-log-deleted', payload);
};

export const emitRoomLogsCleared = (io, userId, payload) => {
  if (!io || !userId) return;
  io.to(`user:${userId}`).emit('room-logs-cleared', payload);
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
  {
    roomId,
    batchId,
    senderId,
    receiverId,
    senderUsername = '',
    receiverUsername = '',
    fileCount,
    totalBytes,
    status,
    files = [],
    startedAt = null,
  }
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

  const mappedFiles = Array.isArray(files)
    ? files.map((f) => ({
        name: f.fileName || f.name || 'file',
        size: Number(f.fileSize ?? f.size ?? 0),
        mimeType: f.mimeType || 'application/octet-stream',
        status,
        verified: status === 'COMPLETED',
      }))
    : [];

  await RoomLog.findOneAndUpdate(
    { roomId, 'batches.batchId': { $ne: batchId } },
    {
      $push: {
        batches: {
          batchId,
          sender: senderId,
          receiver: receiverId || null,
          senderUsername: senderUsername || '',
          receiverUsername: receiverUsername || '',
          fileCount: Number(fileCount || mappedFiles.length || 0),
          totalBytes: Number(totalBytes || 0),
          status,
          startedAt: startedAt ? new Date(startedAt) : new Date(),
          completedAt: new Date(),
          files: mappedFiles,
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

  const updated = await RoomLog.findOneAndUpdate(
    { roomId },
    {
      $set: {
        status: nextStatus,
        closedAt: now,
        lastActivityAt: now,
      },
    },
    { new: true }
  );

  const pruned = await pruneRoomLogIfEligible(updated);
  if (pruned) {
    return null;
  }

  return emitRoomLogUpdated(io, roomId);
};
