import crypto from 'crypto';

const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

const DEFAULT_TURN_TTL_SECONDS = 3600;

const parseUrlList = (raw, allowedPrefixes) => {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => allowedPrefixes.some((prefix) => entry.startsWith(prefix)));
};

/**
 * Generates dynamic WebRTC ICE server config strictly from server-side env vars so
 * TURN credentials and HMAC secrets are never embedded into the frontend bundle.
 */
export const buildIceServersConfig = () => {
  const envStuns = parseUrlList(process.env.STUN_URLS, ['stun:', 'stuns:']);
  const uniqueStuns = Array.from(new Set([...envStuns, ...DEFAULT_STUN_URLS]));

  const iceServers = [];
  if (uniqueStuns.length > 0) {
    iceServers.push({ urls: uniqueStuns });
  }

  const turnUrls = parseUrlList(process.env.TURN_URLS, ['turn:', 'turns:']);
  const staticAuthSecret = (process.env.TURN_STATIC_AUTH_SECRET || '').trim();
  const staticUsername = (process.env.TURN_USERNAME || '').trim();
  const staticCredential = (process.env.TURN_CREDENTIAL || '').trim();

  let relayConfigured = false;
  const ttl = DEFAULT_TURN_TTL_SECONDS;
  let expiresAt = null;

  if (turnUrls.length > 0) {
    if (staticAuthSecret) {
      // Option 2: coturn REST API ephemeral HMAC-SHA1 credentials
      const expiryUnix = Math.floor(Date.now() / 1000) + ttl;
      const username = `${expiryUnix}:drift-drop`;
      const credential = crypto
        .createHmac('sha1', staticAuthSecret)
        .update(username)
        .digest('base64');

      iceServers.push({
        urls: turnUrls,
        username,
        credential,
      });
      relayConfigured = true;
      expiresAt = expiryUnix * 1000;
    } else if (staticUsername && staticCredential) {
      // Option 1: Standard static TURN/TURNS credentials
      iceServers.push({
        urls: turnUrls,
        username: staticUsername,
        credential: staticCredential,
      });
      relayConfigured = true;
      expiresAt = Date.now() + ttl * 1000;
    } else {
      // Unauthenticated relay URLs (rare, still valid if server permits)
      iceServers.push({ urls: turnUrls });
      relayConfigured = true;
      expiresAt = Date.now() + ttl * 1000;
    }
  }

  return {
    iceServers,
    relayConfigured,
    ttl,
    expiresAt,
  };
};
