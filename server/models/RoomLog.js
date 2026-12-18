import mongoose from 'mongoose';

const batchFileSummarySchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    size: {
      type: Number,
      required: true,
      min: 0,
    },
    mimeType: {
      type: String,
      default: 'application/octet-stream',
    },
    status: {
      type: String,
      enum: ['PENDING', 'COMPLETED', 'CANCELLED', 'FAILED', 'REJECTED'],
      default: 'PENDING',
    },
    verified: {
      type: Boolean,
      default: false,
    },
  },
  { _id: false }
);

const batchSummarySchema = new mongoose.Schema(
  {
    batchId: {
      type: String,
      required: true,
    },
    sender: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    receiver: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    senderUsername: {
      type: String,
      default: '',
    },
    receiverUsername: {
      type: String,
      default: '',
    },
    fileCount: {
      type: Number,
      required: true,
      min: 0,
    },
    totalBytes: {
      type: Number,
      required: true,
      min: 0,
    },
    status: {
      type: String,
      enum: ['PENDING_ACCEPT', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'FAILED', 'REJECTED'],
      required: true,
    },
    startedAt: {
      type: Date,
      default: Date.now,
    },
    completedAt: {
      type: Date,
      default: Date.now,
    },
    files: {
      type: [batchFileSummarySchema],
      default: [],
    },
  },
  { _id: false }
);

const roomLogSchema = new mongoose.Schema(
  {
    roomId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    roomCode: {
      type: String,
      default: null,
    },
    connectionMode: {
      type: String,
      enum: ['QR_LINK', 'ROOM_CODE', 'FRIEND_DIRECT'],
      default: 'QR_LINK',
    },
    host: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    guest: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    status: {
      type: String,
      enum: ['WAITING', 'ACTIVE', 'COMPLETED', 'CANCELLED', 'CLOSED'],
      default: 'WAITING',
    },
    totalBatches: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalFiles: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalBytes: {
      type: Number,
      default: 0,
      min: 0,
    },
    openedAt: {
      type: Date,
      default: Date.now,
    },
    closedAt: {
      type: Date,
      default: null,
    },
    lastActivityAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    batches: {
      type: [batchSummarySchema],
      default: [],
    },
    deletedBy: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
      default: [],
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

const RoomLog = mongoose.model('RoomLog', roomLogSchema);

export default RoomLog;
