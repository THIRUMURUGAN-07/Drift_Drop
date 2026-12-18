import mongoose from 'mongoose';

const fileMetaSchema = new mongoose.Schema(
  {
    fileName: {
      type: String,
      required: true,
      trim: true,
    },
    fileSize: {
      type: Number,
      required: true,
      min: 1,
    },
    mimeType: {
      type: String,
      required: true,
      trim: true,
    },
    sha256Hash: {
      type: String,
      required: false,
      default: '',
      lowercase: true,
      validate: {
        validator: (val) => !val || /^[a-f0-9]{64}$/.test(val),
        message: 'sha256Hash must be empty or a 64-char hex string',
      },
    },
  },
  { _id: false }
);

const transferLogSchema = new mongoose.Schema(
  {
    batchId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    parentSessionId: {
      type: String,
      required: true,
      index: true,
    },
    sessionId: {
      type: String,
      required: true,
      index: true,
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
    files: {
      type: [fileMetaSchema],
      required: true,
      validate: {
        validator: (arr) => Array.isArray(arr) && arr.length > 0,
        message: 'At least one file metadata entry is required',
      },
    },
    totalSize: {
      type: Number,
      required: true,
      min: 1,
    },
    status: {
      type: String,
      enum: [
        'PENDING_ACCEPT',
        'IN_PROGRESS',
        'PAUSED',
        'COMPLETED',
        'REJECTED',
        'FAILED',
        'CANCELLED',
      ],
      default: 'PENDING_ACCEPT',
    },
    acknowledgedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

const TransferLog = mongoose.model('TransferLog', transferLogSchema);

export default TransferLog;
