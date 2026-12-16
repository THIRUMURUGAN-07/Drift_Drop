import { BUFFER_LOW_WATER_MARK } from './fileChunker.js';

export const getIceServers = () => {
  const iceServers = [];

  const stunEnv = import.meta.env.VITE_STUN_URL || 'stun:stun.l.google.com:19302';
  const stunUrls = stunEnv
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);

  if (stunUrls.length > 0) {
    iceServers.push({ urls: stunUrls });
  }

  const turnUrl = (import.meta.env.VITE_TURN_URL || '').trim();
  const turnUser = (import.meta.env.VITE_TURN_USER || '').trim();
  const turnPass = (import.meta.env.VITE_TURN_PASS || '').trim();

  if (turnUrl) {
    const turnConfig = { urls: turnUrl };
    if (turnUser) turnConfig.username = turnUser;
    if (turnPass) turnConfig.credential = turnPass;
    iceServers.push(turnConfig);
  }

  return iceServers;
};

/**
 * Manages RTCPeerConnection lifecycle, ICE candidate queuing, and bidirectional
 * multi-batch RTCDataChannel creation.
 */
export class PeerConnectionManager {
  constructor({ socket, sessionId, role, onDataChannel, onStateChange, onError }) {
    this.socket = socket;
    this.sessionId = sessionId;
    this.role = role;
    this.onDataChannel = onDataChannel;
    this.onStateChange = onStateChange;
    this.onError = onError;

    this.pc = new RTCPeerConnection({
      iceServers: getIceServers(),
    });
    this.dataChannel = null;
    this.pendingCandidates = [];
    this.remoteDescSet = false;

    this._bindPeerEvents();
    this._bindSocketEvents();
  }

  _bindPeerEvents() {
    this.pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.socket.emit('ice-candidate', {
          sessionId: this.sessionId,
          candidate: event.candidate,
        });
      }
    };

    this.pc.onconnectionstatechange = () => {
      if (this.onStateChange) {
        this.onStateChange(this.pc.connectionState);
      }
    };

    this.pc.oniceconnectionstatechange = () => {
      if (this.pc.iceConnectionState === 'failed' && this.onError) {
        this.onError(
          new Error('Direct tunnel could not be established. A TURN relay may be required across strict NATs.')
        );
      }
    };

    // Listen for incoming channels on BOTH peers so reverse/bidirectional batches work in the same room
    this.pc.ondatachannel = (event) => {
      const channel = event.channel;
      channel.binaryType = 'arraybuffer';
      channel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;
      this.dataChannel = channel;
      if (this.onDataChannel) {
        this.onDataChannel(channel, 'incoming');
      }
    };
  }

  _bindSocketEvents() {
    this._onOffer = async ({ sessionId, sdp }) => {
      if (sessionId !== this.sessionId) return;
      try {
        await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        this.remoteDescSet = true;
        await this._flushPendingCandidates();

        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.socket.emit('answer', {
          sessionId: this.sessionId,
          sdp: this.pc.localDescription,
        });
      } catch (err) {
        if (this.onError) this.onError(err);
      }
    };

    this._onAnswer = async ({ sessionId, sdp }) => {
      if (sessionId !== this.sessionId) return;
      try {
        await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        this.remoteDescSet = true;
        await this._flushPendingCandidates();
      } catch (err) {
        if (this.onError) this.onError(err);
      }
    };

    this._onIceCandidate = async ({ sessionId, candidate }) => {
      if (sessionId !== this.sessionId || !candidate) return;
      try {
        if (!this.remoteDescSet) {
          this.pendingCandidates.push(candidate);
          return;
        }
        await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        if (this.onError) this.onError(err);
      }
    };

    this.socket.on('offer', this._onOffer);
    this.socket.on('answer', this._onAnswer);
    this.socket.on('ice-candidate', this._onIceCandidate);
  }

  async _flushPendingCandidates() {
    while (this.pendingCandidates.length > 0) {
      const candidate = this.pendingCandidates.shift();
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
  }

  isConnected() {
    return this.pc && this.pc.connectionState === 'connected';
  }

  openNewDataChannel(label = `drift-drop-stream-${Date.now()}`) {
    const channel = this.pc.createDataChannel(label, {
      ordered: true,
    });
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;
    this.dataChannel = channel;
    return channel;
  }

  async initiateOffer(label = 'drift-drop-stream') {
    const channel = this.openNewDataChannel(label);

    if (this.onDataChannel) {
      this.onDataChannel(channel, 'outgoing');
    }

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.socket.emit('offer', {
      sessionId: this.sessionId,
      sdp: this.pc.localDescription,
    });

    return channel;
  }

  destroy() {
    this.socket.off('offer', this._onOffer);
    this.socket.off('answer', this._onAnswer);
    this.socket.off('ice-candidate', this._onIceCandidate);

    if (this.dataChannel && this.dataChannel.readyState !== 'closed') {
      this.dataChannel.close();
    }
    if (this.pc && this.pc.signalingState !== 'closed') {
      this.pc.close();
    }
  }
}
