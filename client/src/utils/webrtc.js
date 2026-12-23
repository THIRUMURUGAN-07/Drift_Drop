import api from '../services/api.js';
import { BUFFER_LOW_WATER_MARK } from './fileChunker.js';

const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

let cachedIceConfig = null;
let cachedIceExpiresAt = 0;

export const getIceServers = () => {
  const iceServers = [];

  const stunEnv = (import.meta.env.VITE_STUN_URL || '').trim();
  const envStuns = stunEnv
    ? stunEnv
        .split(',')
        .map((u) => u.trim())
        .filter((u) => u.startsWith('stun:') || u.startsWith('stuns:'))
    : [];

  const uniqueStuns = Array.from(new Set([...envStuns, ...DEFAULT_STUN_URLS]));
  if (uniqueStuns.length > 0) {
    iceServers.push({ urls: uniqueStuns });
  }

  const turnUrl = (import.meta.env.VITE_TURN_URL || '').trim();
  const turnUser = (import.meta.env.VITE_TURN_USER || '').trim();
  const turnPass = (import.meta.env.VITE_TURN_PASS || '').trim();

  if (turnUrl && (turnUrl.startsWith('turn:') || turnUrl.startsWith('turns:'))) {
    const turnUrls = turnUrl
      .split(',')
      .map((u) => u.trim())
      .filter((u) => u.startsWith('turn:') || u.startsWith('turns:'));

    if (turnUrls.length > 0) {
      const turnConfig = { urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls };
      if (turnUser) turnConfig.username = turnUser;
      if (turnPass) turnConfig.credential = turnPass;
      iceServers.push(turnConfig);
    }
  }

  return iceServers;
};

const getTurnSortPriority = (url) => {
  const lower = String(url || '').toLowerCase();
  if (lower.startsWith('turns:')) return 2;
  if (lower.includes('transport=tcp')) return 1;
  return 0;
};

const isValidClientIceUrl = (u) => {
  if (typeof u !== 'string') return false;
  const trimmed = u.trim();
  const lower = trimmed.toLowerCase();
  const prefixes = ['stun:', 'stuns:', 'turn:', 'turns:'];
  const prefix = prefixes.find((p) => lower.startsWith(p));
  if (!prefix) return false;
  const rest = trimmed.slice(prefix.length).trim();
  if (!rest || /\s/.test(rest)) return false;
  return rest.split(/[?:]/)[0].length >= 2;
};

const countIceUrlTypes = (servers) => {
  let stunCount = 0;
  let turnCount = 0;
  if (!Array.isArray(servers)) return { stunCount, turnCount };
  for (const entry of servers) {
    const urls = Array.isArray(entry?.urls) ? entry.urls : entry?.urls ? [entry.urls] : [];
    for (const url of urls) {
      const lower = String(url || '').toLowerCase();
      if (lower.startsWith('turn:') || lower.startsWith('turns:')) turnCount += 1;
      else if (lower.startsWith('stun:') || lower.startsWith('stuns:')) stunCount += 1;
    }
  }
  return { stunCount, turnCount };
};

const extractSafeIceHost = (rawUrl) => {
  const value = String(rawUrl || '').trim();
  if (!value) return 'unknown';
  const withoutScheme = value.replace(/^(stun|stuns|turn|turns):/i, '');
  const hostPort = withoutScheme.split('?')[0].split('@').pop();
  return hostPort || 'unknown';
};

const isBundleOrContentError = (err) => {
  const msg = String(err?.message || '').toLowerCase();
  return (
    err?.name === 'InvalidStateError' ||
    msg.includes('bundle') ||
    msg.includes('error_content') ||
    msg.includes('m-line') ||
    msg.includes('session description')
  );
};

const sanitizeIceServersArray = (list) => {
  if (!Array.isArray(list)) return [];
  return list
    .map((entry) => {
      if (!entry || !entry.urls) return null;
      const rawUrls = (Array.isArray(entry.urls) ? entry.urls : [entry.urls])
        .map((u) => (typeof u === 'string' ? u.trim() : ''))
        .filter(isValidClientIceUrl);
      if (rawUrls.length === 0) return null;

      // Sort TURN entries UDP-first so browsers avoid TCP-over-SCTP head-of-line collapse
      const urls = Array.from(new Set(rawUrls))
        .map((url, idx) => ({ url, idx, rank: getTurnSortPriority(url) }))
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
        .map((item) => item.url);

      const clean = { urls };
      if (entry.username) clean.username = String(entry.username);
      if (entry.credential) clean.credential = String(entry.credential);
      return clean;
    })
    .filter(Boolean);
};

export const fetchIceServersConfig = async (forceRefresh = false) => {
  if (!forceRefresh && cachedIceConfig && Date.now() < cachedIceExpiresAt - 10000) {
    return cachedIceConfig;
  }

  let data = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await api.get('/transfers/ice-servers');
      data = response.data;
      break;
    } catch {
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
  }

  if (data) {
    const serverList = sanitizeIceServersArray(data?.iceServers);
    const hasServerRelay = Boolean(data?.relayConfigured);

    let finalServers = serverList.length > 0 ? serverList : getIceServers();
    let relayConfigured = hasServerRelay;

    // Fallback to client env TURN overrides ONLY when backend supplies no relay
    if (!hasServerRelay) {
      const clientFallback = sanitizeIceServersArray(getIceServers());
      const clientHasTurn = clientFallback.some((entry) =>
        entry.urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:'))
      );
      if (clientHasTurn) {
        finalServers = clientFallback;
        relayConfigured = true;
      }
    }

    const ttlMs = Number.isFinite(data?.ttl) ? data.ttl * 1000 : 3600 * 1000;
    const counts = countIceUrlTypes(finalServers);
    cachedIceConfig = {
      iceServers: finalServers,
      relayConfigured,
      stunCount: counts.stunCount,
      turnCount: counts.turnCount,
    };
    cachedIceExpiresAt = Number.isFinite(data?.expiresAt) ? data.expiresAt : Date.now() + ttlMs;
    return cachedIceConfig;
  }

  const fallback = sanitizeIceServersArray(getIceServers());
  const counts = countIceUrlTypes(fallback);
  const finalFallback = fallback.length > 0 ? fallback : [{ urls: DEFAULT_STUN_URLS }];
  const finalCounts = countIceUrlTypes(finalFallback);
  cachedIceConfig = {
    iceServers: finalFallback,
    relayConfigured: counts.turnCount > 0,
    stunCount: finalCounts.stunCount,
    turnCount: finalCounts.turnCount,
  };
  // Short 10s negative cache on transient endpoint failure
  cachedIceExpiresAt = Date.now() + 10 * 1000;
  return cachedIceConfig;
};

/**
 * Manages one persistent RTCPeerConnection + one bidirectional RTCDataChannel ('drift-data')
 * per room. Host is always the offerer; Guest is always the answerer.
 */
export class PeerConnectionManager {
  constructor({
    socket,
    sessionId,
    isHost = false,
    iceServers = null,
    relayConfigured = false,
    onDataChannel,
    onMessage,
    onStateChange,
    onIceStateChange,
    onChannelStateChange,
    onRouteDetected,
    onDiagnostic,
    onError,
  }) {
    this.socket = socket;
    this.sessionId = sessionId;
    this.isHost = Boolean(isHost);
    this.customIceServers = sanitizeIceServersArray(iceServers);
    this.relayConfigured = Boolean(relayConfigured);
    this.onDataChannel = onDataChannel;
    this.onMessage = onMessage;
    this.onStateChange = onStateChange;
    this.onIceStateChange = onIceStateChange;
    this.onChannelStateChange = onChannelStateChange;
    this.onRouteDetected = onRouteDetected;
    this.onDiagnostic = onDiagnostic;
    this.onError = onError;

    this.pc = null;
    this.dataChannel = null;
    this.pendingCandidates = [];
    this.makingOffer = false;
    this._negotiationPromise = null;
    this._isRebuilding = false;
    this._pcGeneration = 0;
    this._localCandidateCounts = { host: 0, srflx: 0, relay: 0 };
    this._localPathsLogged = false;
    this._seenIceErrors = new Set();
    this._iceRestartFailedOnce = false;
    this.destroyed = false;
    this.peerMaxMessageSize = null;
    this._disconnectGraceTimer = null;
    this._disconnectRestartCooldownTimer = null;
    this._disconnectRestartAttempted = false;
    this.lastValidRouteInfo = null;
    this._iceConfigLogged = false;

    this.handshakeState = {
      offerSent: false,
      offerReceived: false,
      answerSent: false,
      answerReceived: false,
      iceState: 'new',
      connectionState: 'new',
      channelState: 'none',
    };

    this._createPeerConnection();
    this._bindSocketEvents();
  }

  _emitDiagnostic(message, level = 'info') {
    if (this.onDiagnostic) {
      this.onDiagnostic(message, level);
    }
  }

  _clearDisconnectTimer() {
    if (this._disconnectGraceTimer) {
      clearTimeout(this._disconnectGraceTimer);
      this._disconnectGraceTimer = null;
    }
    if (this._disconnectRestartCooldownTimer) {
      clearTimeout(this._disconnectRestartCooldownTimer);
      this._disconnectRestartCooldownTimer = null;
    }
  }

  _logLocalCandidateSummary(force = false) {
    if (this._localPathsLogged) return;
    const { host, srflx, relay } = this._localCandidateCounts;
    const total = host + srflx + relay;
    if (!force && total === 0) return;
    this._localPathsLogged = true;
    const level = relay === 0 && !this.relayConfigured ? 'info' : 'info';
    this._emitDiagnostic(
      `Local paths gathered: host=${host}, srflx=${srflx}, relay=${relay}`,
      level
    );
  }

  _logPathDiagnostic(label) {
    this.getTransportStats()
      .then((info) => {
        if (this.destroyed) return;
        if (!info || info.route === 'unknown') {
          this._emitDiagnostic(`${label}: no active path negotiated yet`, 'info');
          return;
        }
        this._emitDiagnostic(
          `${label}: ${info.route} (${info.protocol}, relay=${info.relayProtocol}, ${info.localType}->${info.remoteType})`,
          'info'
        );
      })
      .catch(() => {});
  }

  _createPeerConnection() {
    this._pcGeneration += 1;
    const myGen = this._pcGeneration;
    this.pendingCandidates = [];
    this._localCandidateCounts = { host: 0, srflx: 0, relay: 0 };
    this._localPathsLogged = false;
    this._seenIceErrors.clear();
    this._clearDisconnectTimer();

    const fallbackServers = cachedIceConfig?.iceServers || getIceServers();
    const iceServers =
      this.customIceServers && this.customIceServers.length > 0
        ? this.customIceServers
        : fallbackServers;

    if (!this._iceConfigLogged) {
      this._iceConfigLogged = true;
      const { stunCount, turnCount } = countIceUrlTypes(iceServers);
      if (turnCount === 0) {
        this._emitDiagnostic(
          `ICE config loaded: ${stunCount} STUN, 0 TURN (direct only — relay unavailable)`,
          'info'
        );
      } else {
        this._emitDiagnostic(
          `ICE config loaded: ${stunCount} STUN, ${turnCount} TURN`,
          'info'
        );
      }
    }

    // Use default 'balanced' bundlePolicy (avoid 'max-bundle' ERROR_CONTENT on data-channel restarts)
    const pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: 'all',
      iceCandidatePoolSize: 4,
    });
    this.pc = pc;

    pc.onicecandidate = (event) => {
      if (this.destroyed || this._pcGeneration !== myGen) return;
      if (event.candidate) {
        const type = event.candidate.type || '';
        if (type === 'host' || type === 'srflx' || type === 'relay') {
          this._localCandidateCounts[type] += 1;
        }
        if (this.socket) {
          this.socket.emit('ice-candidate', {
            sessionId: this.sessionId,
            candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate,
          });
        }
      } else {
        this._logLocalCandidateSummary(true);
      }
    };

    pc.onicecandidateerror = (event) => {
      if (this.destroyed || this._pcGeneration !== myGen) return;
      const code = event?.errorCode || 0;
      const safeHost = extractSafeIceHost(event?.url);
      const key = `${code}:${safeHost}`;
      if (this._seenIceErrors.has(key)) return;
      this._seenIceErrors.add(key);
      // Skip noisy generic STUN IPv6/unreachable probes (701) only after recording once per host
      this._emitDiagnostic(
        `ICE server error (${code}) from ${safeHost}`,
        code === 401 || code === 403 ? 'error' : 'info'
      );
    };

    pc.onicegatheringstatechange = () => {
      if (this.destroyed || this._pcGeneration !== myGen || !this.pc) return;
      if (this.pc.iceGatheringState === 'complete') {
        this._logLocalCandidateSummary(true);
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.destroyed || this._pcGeneration !== myGen || !this.pc) return;
      const state = this.pc.connectionState;
      this.handshakeState.connectionState = state;
      if (state === 'connected') {
        this._iceRestartFailedOnce = false;
        this._clearDisconnectTimer();
        this.detectConnectionRoute().catch(() => {});
      } else if (state === 'failed') {
        this._logLocalCandidateSummary(true);
        this._logPathDiagnostic('Connection failed');
      }
      if (this.onStateChange) {
        this.onStateChange(state);
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (this.destroyed || this._pcGeneration !== myGen || !this.pc) return;
      const iceState = this.pc.iceConnectionState;
      this.handshakeState.iceState = iceState;

      if (iceState === 'connected' || iceState === 'completed') {
        this._clearDisconnectTimer();
        this._disconnectRestartAttempted = false;
        this._iceRestartFailedOnce = false;
        this._logLocalCandidateSummary(false);
      } else if (iceState === 'disconnected') {
        this._logLocalCandidateSummary(true);
        this._logPathDiagnostic('Path interrupted');
        // Mobile 5G handoffs often fire transient 'disconnected' — wait 7s before one auto restart per episode
        if (!this._disconnectGraceTimer && !this._disconnectRestartAttempted) {
          this._disconnectGraceTimer = setTimeout(() => {
            this._disconnectGraceTimer = null;
            if (this.destroyed || this._pcGeneration !== myGen || !this.pc) return;
            if (this.pc.iceConnectionState === 'disconnected') {
              this._disconnectRestartAttempted = true;
              if (this._disconnectRestartCooldownTimer) {
                clearTimeout(this._disconnectRestartCooldownTimer);
              }
              this._disconnectRestartCooldownTimer = setTimeout(() => {
                this._disconnectRestartCooldownTimer = null;
                this._disconnectRestartAttempted = false;
              }, 20000);

              this._emitDiagnostic('Network interrupted — attempting automatic reconnect');
              if (this.isHost) {
                this.initiateOffer({ iceRestart: true }).catch(() => {});
              } else {
                this.requestRenegotiation({ iceRestart: true });
              }
            }
          }, 7000);
        }
      } else if (iceState === 'failed' || iceState === 'closed') {
        this._clearDisconnectTimer();
      }

      if (this.onIceStateChange) {
        this.onIceStateChange(iceState);
      }
      if (
        iceState === 'checking' ||
        iceState === 'connected' ||
        iceState === 'completed' ||
        iceState === 'disconnected' ||
        iceState === 'failed'
      ) {
        this._emitDiagnostic(
          `Network path check: ${iceState}`,
          iceState === 'failed' ? 'error' : iceState === 'connected' || iceState === 'completed' ? 'accent' : 'info'
        );
      }
    };

    // Guest receives the persistent bidirectional 'drift-data' channel created by Host
    pc.ondatachannel = (event) => {
      if (this.destroyed || this._pcGeneration !== myGen) return;
      this._attachDataChannel(event.channel, 'incoming');
    };
  }

  _attachDataChannel(channel, direction) {
    if (!channel) return;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;
    this.dataChannel = channel;
    this.handshakeState.channelState = channel.readyState;

    const notifyChannelState = (state) => {
      this.handshakeState.channelState = state;
      if (this.onChannelStateChange) {
        this.onChannelStateChange(state, channel);
      }
      this._emitDiagnostic(
        `Data channel state: ${state}`,
        state === 'open' ? 'accent' : state === 'closed' ? 'error' : 'info'
      );
    };

    notifyChannelState(channel.readyState);

    channel.onopen = () => {
      if (this.destroyed) return;
      try {
        const localMax = this.pc?.sctp?.maxMessageSize || 65536;
        channel.send(JSON.stringify({ type: 'PEER_CAPS', maxMessageSize: localMax }));
      } catch {
        // Non-fatal capability exchange failure
      }
      notifyChannelState('open');
      this.detectConnectionRoute().catch(() => {});
      if (this.onDataChannel) {
        this.onDataChannel(channel, direction);
      }
    };

    channel.onclose = () => {
      if (this.destroyed) return;
      notifyChannelState('closed');
    };

    channel.onerror = () => {
      if (this.destroyed) return;
      if (this.onChannelStateChange) {
        this.onChannelStateChange(channel.readyState, channel);
      }
    };

    channel.onmessage = (event) => {
      if (this.destroyed) return;
      if (typeof event.data === 'string') {
        try {
          const parsed = JSON.parse(event.data);
          if (parsed?.type === 'PEER_CAPS' && Number.isFinite(parsed.maxMessageSize)) {
            this.peerMaxMessageSize = parsed.maxMessageSize;
            return;
          }
        } catch {
          // Pass non-JSON or other frames downstream cleanly
        }
      }
      if (this.onMessage) {
        this.onMessage(event.data, channel);
      }
    };

    if (channel.readyState === 'open') {
      try {
        const localMax = this.pc?.sctp?.maxMessageSize || 65536;
        channel.send(JSON.stringify({ type: 'PEER_CAPS', maxMessageSize: localMax }));
      } catch {
        // Ignore
      }
    }

    if (this.onDataChannel && channel.readyState === 'open') {
      this.onDataChannel(channel, direction);
    }
  }

  _bindSocketEvents() {
    this._onOffer = async ({ sessionId, sdp }) => {
      if (sessionId !== this.sessionId || !sdp || this.destroyed) return;
      try {
        this.handshakeState.offerReceived = true;
        this._clearDisconnectTimer();
        this._emitDiagnostic('Handshake offer received');

        if (!this.pc || this.pc.connectionState === 'closed' || this.pc.signalingState === 'closed') {
          this._recreatePeerConnectionOnly();
        }

        // Handle rollback cleanly if an offer arrives mid-local-offer
        if (this.pc.signalingState !== 'stable') {
          try {
            await this.pc.setLocalDescription({ type: 'rollback' });
          } catch {
            // If rollback fails, rebuild cleanly before applying the remote offer
            this._recreatePeerConnectionOnly();
          }
        }

        const activePc = this.pc;
        await activePc.setRemoteDescription(new RTCSessionDescription(sdp));
        await this._flushPendingCandidates();

        const answer = await activePc.createAnswer();
        await activePc.setLocalDescription(answer);

        if (this.destroyed || this.pc !== activePc) return;
        this.socket.emit('answer', {
          sessionId: this.sessionId,
          sdp: activePc.localDescription,
        });
        this.handshakeState.answerSent = true;
        this._emitDiagnostic('Handshake answer sent');
      } catch (err) {
        this._emitDiagnostic(`Handshake answer error: ${err?.message || 'failed'}`, 'error');
        if (this.onError) this.onError(err);
      }
    };

    this._onAnswer = async ({ sessionId, sdp }) => {
      if (sessionId !== this.sessionId || !sdp || this.destroyed || !this.pc) return;
      try {
        this._clearDisconnectTimer();
        this.handshakeState.answerReceived = true;
        this._emitDiagnostic('Handshake answer received');

        if (this.pc.signalingState === 'have-local-offer') {
          await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
          await this._flushPendingCandidates();
        }
      } catch (err) {
        this._emitDiagnostic(`Handshake answer apply error: ${err?.message || 'failed'}`, 'error');
        if (isBundleOrContentError(err)) {
          this._emitDiagnostic('Rebuilding peer connection after incompatible SDP answer', 'info');
          this.initiateOffer({ iceRestart: false, forceRebuild: true }).catch(() => {});
        } else if (this.onError) {
          this.onError(err);
        }
      }
    };

    this._onIceCandidate = async ({ sessionId, candidate }) => {
      if (sessionId !== this.sessionId || !candidate || this.destroyed) return;
      // Ignore empty end-of-candidates entries so addIceCandidate never throws
      if (typeof candidate === 'object' && !candidate.candidate) {
        return;
      }

      if (!this.pc || !this.pc.remoteDescription || !this.pc.remoteDescription.type) {
        this.pendingCandidates.push(candidate);
        return;
      }

      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Stale or duplicate ICE candidate from an earlier generation — safe to ignore
      }
    };

    this.socket.on('offer', this._onOffer);
    this.socket.on('answer', this._onAnswer);
    this.socket.on('ice-candidate', this._onIceCandidate);
  }

  async _flushPendingCandidates() {
    if (!this.pc || !this.pc.remoteDescription || !this.pc.remoteDescription.type) return;
    while (this.pendingCandidates.length > 0) {
      const candidate = this.pendingCandidates.shift();
      if (!candidate || (typeof candidate === 'object' && !candidate.candidate)) {
        continue;
      }
      try {
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale queued candidate
      }
    }
  }

  _recreatePeerConnectionOnly() {
    if (this._isRebuilding) return;
    this._isRebuilding = true;
    try {
      this._clearDisconnectTimer();
      try {
        if (this.dataChannel) {
          this.dataChannel.onopen = null;
          this.dataChannel.onclose = null;
          this.dataChannel.onerror = null;
          this.dataChannel.onmessage = null;
          if (this.dataChannel.readyState !== 'closed') {
            this.dataChannel.close();
          }
        }
      } catch {
        // Ignore
      }
      try {
        if (this.pc) {
          this.pc.onicecandidate = null;
          this.pc.onicecandidateerror = null;
          this.pc.onicegatheringstatechange = null;
          this.pc.onconnectionstatechange = null;
          this.pc.oniceconnectionstatechange = null;
          this.pc.ondatachannel = null;
          this.pc.close();
        }
      } catch {
        // Ignore
      }
      this.dataChannel = null;
      this.pendingCandidates = [];
      this._createPeerConnection();
    } finally {
      this._isRebuilding = false;
    }
  }

  getLiveChannel() {
    return this.dataChannel;
  }

  isChannelOpen() {
    return Boolean(this.dataChannel && this.dataChannel.readyState === 'open');
  }

  isConnectionBroken() {
    if (!this.pc) return true;
    const state = this.pc.connectionState;
    return state === 'failed' || state === 'closed';
  }

  async getTransportStats() {
    if (!this.pc || this.destroyed || typeof this.pc.getStats !== 'function') {
      return this.lastValidRouteInfo;
    }
    try {
      const stats = await this.pc.getStats();
      let selectedPair = null;

      for (const report of stats.values()) {
        if (
          report.type === 'candidate-pair' &&
          report.nominated === true &&
          report.state === 'succeeded'
        ) {
          selectedPair = report;
          break;
        }
      }

      if (!selectedPair) {
        for (const report of stats.values()) {
          if (report.type === 'transport' && report.selectedCandidatePairId) {
            selectedPair = stats.get(report.selectedCandidatePairId);
            break;
          }
        }
      }

      if (!selectedPair) {
        return this.lastValidRouteInfo;
      }

      const local = stats.get(selectedPair.localCandidateId);
      const remote = stats.get(selectedPair.remoteCandidateId);
      const localType = local?.candidateType || local?.type || 'unknown';
      const remoteType = remote?.candidateType || remote?.type || 'unknown';

      let route = this.lastValidRouteInfo?.route || 'unknown';
      if (localType !== 'unknown' || remoteType !== 'unknown') {
        if (localType === 'relay' || remoteType === 'relay') {
          route = 'Relayed';
        } else if (localType === 'host' && remoteType === 'host') {
          route = 'Direct LAN';
        } else {
          route = 'Direct Internet';
        }
      }

      const info = {
        route,
        protocol: local?.protocol || remote?.protocol || 'unknown',
        relayProtocol: local?.relayProtocol || 'n/a',
        localType,
        remoteType,
      };
      if (route !== 'unknown') {
        this.lastValidRouteInfo = info;
      }
      return info;
    } catch {
      return this.lastValidRouteInfo;
    }
  }

  async detectConnectionRoute() {
    const info = await this.getTransportStats();
    if (!info || info.route === 'unknown') return '';
    if (this.onRouteDetected) {
      this.onRouteDetected(info.route);
    }
    return info.route;
  }

  getHandshakeState() {
    return {
      ...this.handshakeState,
      iceState: this.pc?.iceConnectionState || this.handshakeState.iceState,
      connectionState: this.pc?.connectionState || this.handshakeState.connectionState,
      channelState: this.dataChannel?.readyState || this.handshakeState.channelState,
    };
  }

  /**
   * Host creates the single persistent bidirectional 'drift-data' channel and sends a
   * serialized SDP offer. Await setLocalDescription BEFORE emitting or logging.
   * Escalates cleanly to a fresh RTCPeerConnection if iceRestart hits ERROR_CONTENT/BUNDLE errors.
   */
  async initiateOffer({ iceRestart = false, forceRebuild = false } = {}) {
    if (this.destroyed) {
      throw new Error('Peer connection manager has been closed');
    }

    // Serialize all offers so overlapping retries never collide mid-negotiation
    if (this._negotiationPromise) {
      return this._negotiationPromise;
    }

    const execute = async () => {
      this.makingOffer = true;
      this._clearDisconnectTimer();

      const attemptOfferOnPc = async (restartFlag) => {
        const activePc = this.pc;
        if (!activePc || activePc.connectionState === 'closed') {
          throw new Error('Peer connection closed before creating offer');
        }

        const offer = await activePc.createOffer(restartFlag ? { iceRestart: true } : undefined);
        if (!offer?.sdp || !offer.sdp.includes('m=application')) {
          throw new Error('Generated offer SDP is missing data channel media line');
        }
        await activePc.setLocalDescription(offer);
        if (this.destroyed || this.pc !== activePc) return false;

        this.socket.emit('offer', {
          sessionId: this.sessionId,
          sdp: activePc.localDescription,
        });
        this.handshakeState.offerSent = true;
        this._emitDiagnostic(
          restartFlag ? 'Handshake offer sent (connection retry)' : 'Handshake offer sent'
        );
        return true;
      };

      const rebuildFreshAndOffer = async (reasonMsg) => {
        if (reasonMsg) {
          this._emitDiagnostic(reasonMsg, 'info');
        }
        this._recreatePeerConnectionOnly();
        const freshChannel = this.pc.createDataChannel('drift-data', { ordered: true });
        this._attachDataChannel(freshChannel, 'outgoing');
        this._iceRestartFailedOnce = false;
        await attemptOfferOnPc(false);
      };

      try {
        const needsRebuild =
          forceRebuild ||
          !this.pc ||
          this.pc.connectionState === 'failed' ||
          this.pc.connectionState === 'closed' ||
          (iceRestart && this._iceRestartFailedOnce);

        if (needsRebuild) {
          await rebuildFreshAndOffer(
            forceRebuild ? 'Rebuilding fresh peer connection…' : ''
          );
          return this.dataChannel;
        }

        // Never call createDataChannel again on a live reconnect unless channel is absent/closed
        const hasLiveChannel =
          Boolean(this.dataChannel) && this.dataChannel.readyState !== 'closed';
        if (!hasLiveChannel) {
          if (this.pc.signalingState !== 'stable') {
            await rebuildFreshAndOffer('Rebuilding fresh peer connection for data channel…');
            return this.dataChannel;
          }
          const channel = this.pc.createDataChannel('drift-data', { ordered: true });
          this._attachDataChannel(channel, 'outgoing');
        }

        // Do not call createOffer({ iceRestart: true }) unless signalingState is stable
        if (this.pc.signalingState !== 'stable') {
          if (!iceRestart) {
            return this.dataChannel;
          }
          await rebuildFreshAndOffer('Signaling busy during retry — rebuilding fresh peer connection…');
          return this.dataChannel;
        }

        try {
          await attemptOfferOnPc(iceRestart);
        } catch (err) {
          if (iceRestart || isBundleOrContentError(err)) {
            this._iceRestartFailedOnce = true;
            await rebuildFreshAndOffer(
              'Reconnect offer rejected — rebuilding fresh peer connection…'
            );
          } else {
            throw err;
          }
        }

        return this.dataChannel;
      } finally {
        this.makingOffer = false;
      }
    };

    this._negotiationPromise = execute().finally(() => {
      this._negotiationPromise = null;
    });

    return this._negotiationPromise;
  }

  /**
   * Guest requests the Host to initiate/restart negotiation so only Host sends offers (no glare).
   */
  requestRenegotiation({ iceRestart = false } = {}) {
    if (this.destroyed || !this.socket) return;
    this.socket.emit('renegotiate-request', {
      sessionId: this.sessionId,
      iceRestart,
    });
    this._emitDiagnostic('Requested peer handshake refresh');
  }

  updateIceServers(servers, relayConfigured = false) {
    const clean = sanitizeIceServersArray(servers);
    if (clean.length > 0) {
      this.customIceServers = clean;
      this.relayConfigured = Boolean(relayConfigured);
      const { stunCount, turnCount } = countIceUrlTypes(clean);
      this._emitDiagnostic(
        turnCount === 0
          ? `ICE config updated: ${stunCount} STUN, 0 TURN (direct only)`
          : `ICE config updated: ${stunCount} STUN, ${turnCount} TURN`,
        'info'
      );
      if (this.pc && typeof this.pc.setConfiguration === 'function') {
        try {
          this.pc.setConfiguration({
            iceServers: clean,
            iceTransportPolicy: 'all',
            iceCandidatePoolSize: 4,
          });
        } catch {
          // Will apply on next peer connection creation/recreate
        }
      }
    }
  }

  destroy() {
    this.destroyed = true;
    this._clearDisconnectTimer();
    if (this.socket) {
      if (this._onOffer) this.socket.off('offer', this._onOffer);
      if (this._onAnswer) this.socket.off('answer', this._onAnswer);
      if (this._onIceCandidate) this.socket.off('ice-candidate', this._onIceCandidate);
    }

    try {
      if (this.dataChannel) {
        this.dataChannel.onopen = null;
        this.dataChannel.onclose = null;
        this.dataChannel.onerror = null;
        this.dataChannel.onmessage = null;
        if (this.dataChannel.readyState !== 'closed') {
          this.dataChannel.close();
        }
      }
    } catch {
      // Ignore cleanup errors
    }

    try {
      if (this.pc) {
        this.pc.onicecandidate = null;
        this.pc.onicecandidateerror = null;
        this.pc.onicegatheringstatechange = null;
        this.pc.onconnectionstatechange = null;
        this.pc.oniceconnectionstatechange = null;
        this.pc.ondatachannel = null;
        this.pc.close();
      }
    } catch {
      // Ignore cleanup errors
    }

    this.dataChannel = null;
    this.pc = null;
    this.pendingCandidates = [];
  }
}
