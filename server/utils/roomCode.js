import crypto from 'crypto';

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_REGEX = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/;

export const generateRawRoomCode = () => {
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    const idx = crypto.randomInt(0, ROOM_CODE_ALPHABET.length);
    raw += ROOM_CODE_ALPHABET[idx];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
};

export const normalizeRoomCode = (input) => {
  const cleaned = String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

  if (cleaned.length !== 8) {
    return null;
  }

  const formatted = `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  return ROOM_CODE_REGEX.test(formatted) ? formatted : null;
};

export const hashRoomCode = (normalizedCode) =>
  crypto.createHash('sha256').update(String(normalizedCode || '')).digest('hex');

export const generateUniqueRoomCode = async (RoomModel) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const roomCode = generateRawRoomCode();
    const roomCodeHash = hashRoomCode(roomCode);
    const existing = await RoomModel.findOne({
      roomCodeHash,
      isLocked: false,
      roomCodeExpiresAt: { $gt: new Date() },
    }).select('_id');

    if (!existing) {
      return { roomCode, roomCodeHash };
    }
  }
  throw new Error('Unable to allocate a unique room code. Please try again.');
};
