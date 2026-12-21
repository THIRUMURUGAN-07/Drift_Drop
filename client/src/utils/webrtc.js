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
  const prefixes = ['stun:', 'stuns:', 'turn:', 'turns:'];
  const prefix = prefixes.find((p) => trimmed.startsWith(p));
  if (!prefix) return false;
  const rest = trimmed.slice(prefix.length).trim();
  if (!rest || /\s/.test(rest)) return false;
  return rest.split(/[?:]/)[0].length >= 2;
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
  if (!forceRefresh && cachedIceConfig && Date.now() < cachedIceExpiresAt - 60000) {
    return cachedIceConfig;
  }

  try {
    const { data } = await api.get('/transfers/ice-servers');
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
    cachedIceConfig = { iceServers: finalServers, relayConfigured };
    cachedIceExpiresAt = Number.isFinite(data?.expiresAt) ? data.expiresAt : Date.now() + ttlMs;
    return cachedIceConfig;
  } catch {
    const fallback = sanitizeIceServersArray(getIceServers());
    const hasTurn = fallback.some((entry) =>
      entry.urls.some((u) => u.startsWith('turn:') || u.startsWith('turns:'))
    );
    cachedIceConfig = {
      iceServers: fallback.length > 0 ? fallback : [{ urls: DEFAULT_STUN_URLS }],
      relayConfigured: hasTurn,
    };
    cachedIceExpiresAt = Date.now() + 60 * 1000;
    return cachedIceConfig;
  }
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
    this.remoteDescSet = false;
    this.makingOffer = false;
    this.destroyed = false;
    this.peerMaxMessageSize = null;
    this._disconnectGraceTimer = null;
    this._disconnectRestartCooldownTimer = null;
    this._disconnectRestartAttempted = false;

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

  _createPeerConnection() {
    this.remoteDescSet = false;
    this.pendingCandidates = [];
    this._clearDisconnectTimer();

    const fallbackServers = cachedIceConfig?.iceServers || getIceServers();
    const iceServers =
      this.customIceServers && this.customIceServers.length > 0
        ? this.customIceServers
        : fallbackServers;

    this.pc = new RTCPeerConnection({
      iceServers,
      iceTransportPolicy: 'all',
      bundlePolicy: 'max-bundle',
      iceCandidatePoolSize: 4,
    });

    this.pc.onicecandidate = (event) => {
      if (event.candidate && this.socket && !this.destroyed) {
        this.socket.emit('ice-candidate', {
          sessionId: this.sessionId,
          candidate: event.candidate.toJSON ? event.candidate.toJSON() : event.candidate,
        });
      }
    };

    this.pc.onconnectionstatechange = () => {
      if (!this.pc || this.destroyed) return;
      const state = this.pc.connectionState;
      this.handshakeState.connectionState = state;
      if (state === 'connected') {
        this.detectConnectionRoute().catch(() => {});
      }
      if (this.onStateChange) {
        this.onStateChange(state);
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      if (!this.pc || this.destroyed) return;
      const iceState = this.pc.iceConnectionState;
      this.handshakeState.iceState = iceState;

      if (iceState === 'connected' || iceState === 'completed') {
        this._clearDisconnectTimer();
        this._disconnectRestartAttempted = false;
      } else if (iceState === 'disconnected') {
        // Mobile 5G handoffs often fire transient 'disconnected' — wait 7s before one auto restart per episode
        if (!this._disconnectGraceTimer && !this._disconnectRestartAttempted) {
          this._disconnectGraceTimer = setTimeout(() => {
            this._disconnectGraceTimer = null;
            if (this.destroyed || !this.pc) return;
            if (this.pc.iceConnectionState === 'disconnected') {
              this._disconnectRestartAttempted = true;
              // Allow another recovery attempt in a future disconnect epoch after backoff cooldown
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
    this.pc.ondatachannel = (event) => {
      if (this.destroyed) return;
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
        this._emitDiagnostic('Handshake offer received');

        if (!this.pc || this.pc.connectionState === 'closed' || this.pc.signalingState === 'closed') {
          this._recreatePeerConnectionOnly();
        }

        // Handle rollback cleanly if an offer arrives mid-local-offer
        if (this.pc.signalingState !== 'stable') {
          try {
            await this.pc.setLocalDescription({ type: 'rollback' });
          } catch {
            // Ignore if rollback is unsupported or unnecessary
          }
        }

        await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        this.remoteDescSet = true;
        await this._flushPendingCandidates();

        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);

        this.socket.emit('answer', {
          sessionId: this.sessionId,
          sdp: this.pc.localDescription,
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
        this.handshakeState.answerReceived = true;
        this._emitDiagnostic('Handshake answer received');

        if (this.pc.signalingState === 'have-local-offer') {
          await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
          this.remoteDescSet = true;
          await this._flushPendingCandidates();
        }
      } catch (err) {
        this._emitDiagnostic(`Handshake answer apply error: ${err?.message || 'failed'}`, 'error');
        if (this.onError) this.onError(err);
      }
    };

    this._onIceCandidate = async ({ sessionId, candidate }) => {
      if (sessionId !== this.sessionId || !candidate || this.destroyed) return;
      // Ignore empty end-of-candidates entries so addIceCandidate never throws
      if (typeof candidate === 'object' && !candidate.candidate) {
        return;
      }

      if (!this.pc || !this.remoteDescSet) {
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
    if (!this.pc || !this.remoteDescSet) return;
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
        this.pc.onconnectionstatechange = null;
        this.pc.oniceconnectionstatechange = null;
        this.pc.ondatachannel = null;
        this.pc.close();
      }
    } catch {
      // Ignore
    }
    this.dataChannel = null;
    this._createPeerConnection();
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
      return null;
    }
    try {
      const stats = await this.pc.getStats();
      let selectedPair = null;
      let packetsLost = null;
      let retransmits = 0;

      for (const report of stats.values()) {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          selectedPair = stats.get(report.selectedCandidatePairId);
        } else if (report.type === 'remote-inbound-rtp' && Number.isFinite(report.packetsLost)) {
          packetsLost = (packetsLost || 0) + report.packetsLost;
        } else if (report.type === 'outbound-rtp' && Number.isFinite(report.retransmittedPacketsSent)) {
          retransmits += report.retransmittedPacketsSent;
        }
      }

      if (!selectedPair) {
        for (const report of stats.values()) {
          if (
            report.type === 'candidate-pair' &&
            (report.selected === true || (report.nominated && report.state === 'succeeded'))
          ) {
            selectedPair = report;
            break;
          }
        }
      }

      const local = selectedPair ? stats.get(selectedPair.localCandidateId) : null;
      const remote = selectedPair ? stats.get(selectedPair.remoteCandidateId) : null;
      const localType = local?.candidateType || local?.type || 'unknown';
      const remoteType = remote?.candidateType || remote?.type || 'unknown';

      let route = 'unknown';
      if (localType !== 'unknown' || remoteType !== 'unknown') {
        if (localType === 'relay' || remoteType === 'relay') {
          route = 'Relayed';
        } else if (localType === 'host' && remoteType === 'host') {
          route = 'Direct LAN';
        } else {
          route = 'Direct Internet';
        }
      }

      return {
        route,
        protocol: local?.protocol || remote?.protocol || 'unknown',
        relayProtocol: local?.relayProtocol || 'n/a',
        remoteRelayProtocol: remote?.relayProtocol || 'n/a',
        localType,
        remoteType,
        rttMs: Number.isFinite(selectedPair?.currentRoundTripTime)
          ? Number((selectedPair.currentRoundTripTime * 1000).toFixed(1))
          : null,
        availableOutgoingBitrateMbps: Number.isFinite(selectedPair?.availableOutgoingBitrate)
          ? Number((selectedPair.availableOutgoingBitrate / 1e6).toFixed(2))
          : null,
        packetsLost,
        retransmits,
        bytesSent: selectedPair?.bytesSent ?? null,
        bytesReceived: selectedPair?.bytesReceived ?? null,
        sctpMaxMessageSize: this.pc?.sctp?.maxMessageSize || null,
      };
    } catch {
      return null;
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
   * Host creates the single persistent bidirectional 'drift-data' channel (unless already open)
   * and sends an SDP offer. Supports { iceRestart: true } for recovery without recreating PC.
   */
  async initiateOffer({ iceRestart = false } = {}) {
    if (this.destroyed) {
      throw new Error('Peer connection manager has been closed');
    }

    if (this.makingOffer && !iceRestart) {
      return this.dataChannel;
    }

    // If PC failed/closed completely, recreate a fresh RTCPeerConnection
    if (!this.pc || this.pc.connectionState === 'failed' || this.pc.connectionState === 'closed') {
      this._recreatePeerConnectionOnly();
    }

    // Create the single persistent channel only if absent or closed
    if (!this.dataChannel || this.dataChannel.readyState === 'closed') {
      const channel = this.pc.createDataChannel('drift-data', {
        ordered: true,
      });
      this._attachDataChannel(channel, 'outgoing');
    }

    // If signaling got stuck in have-local-offer during an iceRestart, rollback first
    if (iceRestart && this.pc.signalingState !== 'stable') {
      try {
        await this.pc.setLocalDescription({ type: 'rollback' });
      } catch {
        // Ignore rollback failure and recreate if needed
        if (this.pc.signalingState !== 'stable') {
          this._recreatePeerConnectionOnly();
          const channel = this.pc.createDataChannel('drift-data', { ordered: true });
          this._attachDataChannel(channel, 'outgoing');
        }
      }
    }

    try {
      this.makingOffer = true;
      const offer = await this.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
      await this.pc.setLocalDescription(offer);

      this.socket.emit('offer', {
        sessionId: this.sessionId,
        sdp: this.pc.localDescription,
      });
      this.handshakeState.offerSent = true;
      this._emitDiagnostic(
        iceRestart ? 'Handshake offer sent (connection retry)' : 'Handshake offer sent'
      );
      return this.dataChannel;
    } finally {
      this.makingOffer = false;
    }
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
      if (this.pc && typeof this.pc.setConfiguration === 'function') {
        try {
          this.pc.setConfiguration({
            iceServers: clean,
            iceTransportPolicy: 'all',
            bundlePolicy: 'max-bundle',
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
