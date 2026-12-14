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
 * Manages RTCPeerConnection lifecycle, ICE candidate queuing, and DataChannel setup.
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
        this.socket.emit('webrtc-ice-candidate', {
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
        this.onError(new Error('ICE connection failed. A TURN relay may be required across strict NATs.'));
      }
    };

    if (this.role === 'receiver') {
      this.pc.ondatachannel = (event) => {
        const channel = event.channel;
        channel.binaryType = 'arraybuffer';
        this.dataChannel = channel;
        if (this.onDataChannel) {
          this.onDataChannel(channel);
        }
      };
    }
  }

  _bindSocketEvents() {
    this._onOffer = async ({ sessionId, sdp }) => {
      if (sessionId !== this.sessionId || this.role !== 'receiver') return;
      try {
        await this.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        this.remoteDescSet = true;
        await this._flushPendingCandidates();

        const answer = await this.pc.createAnswer();
        await this.pc.setLocalDescription(answer);
        this.socket.emit('webrtc-answer', {
          sessionId: this.sessionId,
          sdp: this.pc.localDescription,
        });
      } catch (err) {
        if (this.onError) this.onError(err);
      }
    };

    this._onAnswer = async ({ sessionId, sdp }) => {
      if (sessionId !== this.sessionId || this.role !== 'sender') return;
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

    this.socket.on('webrtc-offer', this._onOffer);
    this.socket.on('webrtc-answer', this._onAnswer);
    this.socket.on('webrtc-ice-candidate', this._onIceCandidate);
  }

  async _flushPendingCandidates() {
    while (this.pendingCandidates.length > 0) {
      const candidate = this.pendingCandidates.shift();
      await this.pc.addIceCandidate(new RTCIceCandidate(candidate));
    }
  }

  async initiateOffer() {
    if (this.role !== 'sender') {
      throw new Error('Only the sender initiates the WebRTC offer');
    }

    const channel = this.pc.createDataChannel('drift-drop-stream', {
      ordered: true,
    });
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = BUFFER_LOW_WATER_MARK;
    this.dataChannel = channel;

    if (this.onDataChannel) {
      this.onDataChannel(channel);
    }

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    this.socket.emit('webrtc-offer', {
      sessionId: this.sessionId,
      sdp: this.pc.localDescription,
    });
  }

  destroy() {
    this.socket.off('webrtc-offer', this._onOffer);
    this.socket.off('webrtc-answer', this._onAnswer);
    this.socket.off('webrtc-ice-candidate', this._onIceCandidate);

    if (this.dataChannel && this.dataChannel.readyState !== 'closed') {
      this.dataChannel.close();
    }
    if (this.pc && this.pc.signalingState !== 'closed') {
      this.pc.close();
    }
  }
}
