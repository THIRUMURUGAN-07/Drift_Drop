import { BUFFER_LOW_WATER_MARK } from './fileChunker.js';

const DEFAULT_STUN_URLS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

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

/**
 * Manages one persistent RTCPeerConnection + one bidirectional RTCDataChannel ('drift-data')
 * per room. Host is always the offerer; Guest is always the answerer.
 */
export class PeerConnectionManager {
  constructor({
    socket,
    sessionId,
    isHost = false,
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

  _createPeerConnection() {
    this.remoteDescSet = false;
    this.pendingCandidates = [];

    const iceServers = getIceServers();
    this.pc = new RTCPeerConnection({
      iceServers,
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

  async detectConnectionRoute() {
    if (!this.pc || this.destroyed || typeof this.pc.getStats !== 'function') {
      return '';
    }
    try {
      const stats = await this.pc.getStats();
      let selectedPair = null;

      for (const report of stats.values()) {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          selectedPair = stats.get(report.selectedCandidatePairId);
          break;
        }
      }

      if (!selectedPair) {
        for (const report of stats.values()) {
          if (
            report.type === 'candidate-pair' &&
            (report.selected || (report.nominated && report.state === 'succeeded'))
          ) {
            selectedPair = report;
            break;
          }
        }
      }

      if (!selectedPair) return '';

      const local = stats.get(selectedPair.localCandidateId);
      const remote = stats.get(selectedPair.remoteCandidateId);
      const localType = local?.candidateType || '';
      const remoteType = remote?.candidateType || '';

      let route = 'Direct Internet';
      if (localType === 'relay' || remoteType === 'relay') {
        route = 'Relayed';
      } else if (localType === 'host' && remoteType === 'host') {
        route = 'Direct LAN';
      }

      if (this.onRouteDetected) {
        this.onRouteDetected(route);
      }
      return route;
    } catch {
      return '';
    }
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

  destroy() {
    this.destroyed = true;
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
