import crypto from 'crypto';

const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

const DEFAULT_TURN_TTL_SECONDS = 3600;

const stripQuotes = (value) => {
  let result = String(value ?? '').trim();
  while (
    result.length >= 2 &&
    ((result.startsWith('"') && result.endsWith('"')) ||
      (result.startsWith("'") && result.endsWith("'")))
  ) {
    result = result.slice(1, -1).trim();
  }
  return result;
};

const isValidIceUrl = (entry, allowedPrefixes) => {
  if (!entry || typeof entry !== 'string') return false;
  const lower = entry.toLowerCase();
  const matchedPrefix = allowedPrefixes.find((prefix) => lower.startsWith(prefix));
  if (!matchedPrefix) return false;
  // Require a non-empty host after the scheme (e.g., reject bare "turn:" or "turns: ")
  const remainder = entry.slice(matchedPrefix.length).trim();
  if (!remainder || /\s/.test(remainder)) return false;
  const hostPart = remainder.split(/[?:]/)[0];
  return Boolean(hostPart && hostPart.length >= 2);
};

const parseUrlList = (raw, allowedPrefixes) => {
  if (!raw || typeof raw !== 'string') return [];
  const cleaned = stripQuotes(raw);
  if (!cleaned) return [];

  let entries;
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    try {
      const parsed = JSON.parse(cleaned);
      entries = Array.isArray(parsed) ? parsed : [];
    } catch {
      entries = cleaned.slice(1, -1).split(',');
    }
  } else {
    entries = cleaned.split(/[\s,]+/);
  }

  return entries
    .map((entry) => stripQuotes(entry))
    .filter((entry) => isValidIceUrl(entry, allowedPrefixes));
};

// Priority: 0 = TURN UDP (fastest, no TCP-over-SCTP collapse), 1 = TURN TCP, 2 = TURNS TLS/TCP
const getTurnSortPriority = (url) => {
  const lower = url.toLowerCase();
  if (lower.startsWith('turns:')) return 2;
  if (lower.includes('transport=tcp')) return 1;
  return 0;
};

const sortTurnUrlsUdpFirst = (urls) => {
  const unique = Array.from(new Set(urls));
  return unique
    .map((url, idx) => ({ url, idx, rank: getTurnSortPriority(url) }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    .map((item) => item.url);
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

  const turnUrls = sortTurnUrlsUdpFirst(parseUrlList(process.env.TURN_URLS, ['turn:', 'turns:']));
  const staticAuthSecret = stripQuotes(process.env.TURN_STATIC_AUTH_SECRET);
  const staticUsername = stripQuotes(process.env.TURN_USERNAME);
  const staticCredential = stripQuotes(process.env.TURN_CREDENTIAL);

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
    stunCount: uniqueStuns.length,
    turnCount: turnUrls.length,
    ttl,
    expiresAt,
  };
};
