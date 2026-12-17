import mongoose from 'mongoose';

const roomSchema = new mongoose.Schema(
  {
    sessionId: {
      type: String,
      required: true,
      unique: true,
      index: true,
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
    },
    guest: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    roomTokenHash: {
      type: String,
      required: true,
      select: false,
    },
    roomCodeHash: {
      type: String,
      default: null,
      select: false,
      index: true,
    },
    roomCodeExpiresAt: {
      type: Date,
      default: null,
    },
    isLocked: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

const Room = mongoose.model('Room', roomSchema);

export default Room;
