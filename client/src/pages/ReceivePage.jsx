import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { ArrowLeft, XCircle } from 'lucide-react';
import api from '../services/api.js';
import { getSocket } from '../services/socket.js';
import { useAuth } from '../context/AuthContext.jsx';
import { importKeyFromBase64Url } from '../utils/crypto.js';
import { attachReceiverStream, prepareDiskWriters } from '../utils/fileChunker.js';
import { PeerConnectionManager } from '../utils/webrtc.js';
import AcceptPrompt from '../components/AcceptPrompt.jsx';
import TransferProgress from '../components/TransferProgress.jsx';

const ReceivePage = () => {
  const { sessionId } = useParams();
  const location = useLocation();
  const { token } = useAuth();

  const keyFromHash = useMemo(() => {
    const hash = location.hash || window.location.hash || '';
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    return params.get('key');
  }, [location.hash]);

  const [transfer, setTransfer] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [phase, setPhase] = useState('prompt'); // prompt | transferring | declined | error
  const [acceptBusy, setAcceptBusy] = useState(false);

  const [status, setStatus] = useState('PENDING_ACCEPT');
  const [connectionState, setConnectionState] = useState('');
  const [progress, setProgress] = useState(null);
  const [verificationResults, setVerificationResults] = useState([]);
  const [allVerified, setAllVerified] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [ackBusy, setAckBusy] = useState(false);

  const peerManagerRef = useRef(null);
  const preopenedWritersRef = useRef(null);

  const cleanupPeer = useCallback(() => {
    if (peerManagerRef.current) {
      peerManagerRef.current.destroy();
      peerManagerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cleanupPeer();
    };
  }, [cleanupPeer]);

  // Fetch metadata and join the Socket.IO signaling room as receiver
  useEffect(() => {
    if (!sessionId || !token) return undefined;

    let active = true;
    const socket = getSocket(token);

    const loadSession = async () => {
      try {
        const { data } = await api.get(`/transfers/${sessionId}`);
        if (!active) return;
        setTransfer(data.transfer);
        setStatus(data.transfer.status);
        if (data.transfer.status === 'REJECTED') {
          setPhase('declined');
        } else if (data.transfer.status === 'COMPLETED') {
          setAcknowledged(true);
          setPhase('transferring');
        }
      } catch (err) {
        if (active) {
          setError(err.response?.data?.message || 'Unable to locate transfer session');
          setPhase('error');
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    const onRoomJoined = ({ transfer: roomTransfer }) => {
      if (!active || !roomTransfer) return;
      setTransfer(roomTransfer);
      setStatus(roomTransfer.status);
    };

    const onTransferAcknowledged = ({ status: ackStatus }) => {
      if (!active) return;
      setStatus(ackStatus);
      setAcknowledged(true);
      setAckBusy(false);
    };

    const onTransferFailed = ({ reason }) => {
      if (!active) return;
      setError(reason || 'Transfer failed');
      setStatus('FAILED');
      cleanupPeer();
    };

    const onRoomError = ({ message }) => {
      if (!active) return;
      setError(message);
    };

    socket.on('room-joined', onRoomJoined);
    socket.on('transfer-acknowledged', onTransferAcknowledged);
    socket.on('transfer-failed', onTransferFailed);
    socket.on('room-error', onRoomError);

    socket.emit('join-room', { sessionId, role: 'receiver' });
    loadSession();

    return () => {
      active = false;
      socket.off('room-joined', onRoomJoined);
      socket.off('transfer-acknowledged', onTransferAcknowledged);
      socket.off('transfer-failed', onTransferFailed);
      socket.off('room-error', onRoomError);
    };
  }, [sessionId, token, cleanupPeer]);

  const handleAccept = async () => {
    if (!transfer || !keyFromHash) return;

    setError('');
    setAcceptBusy(true);

    try {
      // Request File System Access handle immediately inside user gesture
      try {
        preopenedWritersRef.current = await prepareDiskWriters(transfer.files);
      } catch (pickerErr) {
        if (pickerErr.name === 'AbortError') {
          setAcceptBusy(false);
          setError('Save location selection was cancelled. Click Accept Transfer to choose a destination.');
          return;
        }
        // Fallback cleanly to Blob streaming if browser blocks or rejects picker
        preopenedWritersRef.current = new Map();
      }

      const aesKey = await importKeyFromBase64Url(keyFromHash);
      const socket = getSocket(token);

      cleanupPeer();

      const manager = new PeerConnectionManager({
        socket,
        sessionId,
        role: 'receiver',
        onStateChange: (state) => setConnectionState(state),
        onError: (err) => {
          setError(err.message);
          setStatus('FAILED');
          socket.emit('transfer-failed', { sessionId, reason: err.message });
        },
        onDataChannel: (channel) => {
          attachReceiverStream({
            dataChannel: channel,
            aesKey,
            expectedFiles: transfer.files,
            preopenedWriters: preopenedWritersRef.current,
            onProgress: (metrics) => setProgress(metrics),
            onComplete: ({ verificationResults: results, allVerified: verified }) => {
              setVerificationResults(results);
              setAllVerified(verified);
              if (!verified) {
                setError('File integrity verification mismatch detected on received payload.');
              }
            },
            onError: (err) => {
              setError(err.message);
              setStatus('FAILED');
              socket.emit('transfer-failed', { sessionId, reason: err.message });
            },
          });
        },
      });

      peerManagerRef.current = manager;
      socket.emit('accept-transfer', { sessionId }, async (ackRes) => {
        if (ackRes && !ackRes.ok) {
          try {
            await api.patch(`/transfers/${sessionId}/status`, { status: 'IN_PROGRESS' });
          } catch {
            // Surface socket error if REST fallback also fails
          }
        }
      });
      setStatus('IN_PROGRESS');
      setPhase('transferring');
    } catch (err) {
      setError(err.message || 'Failed to initialize decryption or WebRTC connection');
    } finally {
      setAcceptBusy(false);
    }
  };

  const handleDecline = async () => {
    const socket = getSocket(token);
    socket.emit('reject-transfer', { sessionId, reason: 'Declined by receiver' }, async (ackRes) => {
      if (!ackRes?.ok) {
        await api.patch(`/transfers/${sessionId}/status`, { status: 'REJECTED' }).catch(() => {});
      }
    });
    setStatus('REJECTED');
    setPhase('declined');
    cleanupPeer();
  };

  const handleAcknowledge = async () => {
    setAckBusy(true);
    const socket = getSocket(token);
    const targetStatus = allVerified ? 'COMPLETED' : 'FAILED';
    let settled = false;

    // Fallback to authenticated REST endpoint if socket event drops right at completion
    const fallbackTimer = setTimeout(async () => {
      if (settled) return;
      try {
        const { data } = await api.patch(`/transfers/${sessionId}/status`, { status: targetStatus });
        setStatus(data.transfer?.status || targetStatus);
        setAcknowledged(true);
      } catch (err) {
        setError(err.response?.data?.message || 'Failed to log receipt acknowledgment');
      } finally {
        setAckBusy(false);
      }
    }, 3000);

    socket.emit('transfer-ack', { sessionId, verified: allVerified }, async (ackRes) => {
      settled = true;
      clearTimeout(fallbackTimer);
      if (ackRes?.ok) {
        setStatus(ackRes.status || targetStatus);
        setAcknowledged(true);
        setAckBusy(false);
      } else {
        try {
          const { data } = await api.patch(`/transfers/${sessionId}/status`, { status: targetStatus });
          setStatus(data.transfer?.status || targetStatus);
          setAcknowledged(true);
        } catch (err) {
          setError(err.response?.data?.message || ackRes?.message || 'Failed to acknowledge receipt');
        } finally {
          setAckBusy(false);
        }
      }
    });
  };

  if (loading) {
    return (
      <div className="card" style={{ textAlign: 'center', padding: '3rem' }}>
        <p className="mono" style={{ color: '#86EFAC' }}>
          VERIFYING TRANSFER SESSION…
        </p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', maxWidth: '760px', margin: '0 auto' }}>
      <div>
        <Link to="/" className="btn-secondary" style={{ textDecoration: 'none' }}>
          <ArrowLeft size={15} />
          <span>Back to Workspace</span>
        </Link>
      </div>

      {error && <div className="alert-error">{error}</div>}

      {phase === 'prompt' && transfer && (
        <AcceptPrompt
          transfer={transfer}
          hasDecryptionKey={Boolean(keyFromHash)}
          onAccept={handleAccept}
          onDecline={handleDecline}
          busy={acceptBusy}
        />
      )}

      {phase === 'transferring' && (
        <TransferProgress
          role="receiver"
          progress={progress}
          connectionState={connectionState}
          status={status}
          verificationResults={verificationResults}
          acknowledged={acknowledged}
          onAcknowledge={handleAcknowledge}
          ackBusy={ackBusy}
        />
      )}

      {phase === 'declined' && (
        <div className="card" style={{ textAlign: 'center', padding: '2.5rem' }}>
          <XCircle size={32} style={{ color: '#FCA5A5', marginBottom: '0.75rem' }} />
          <h2 className="section-title">Transfer Declined</h2>
          <p className="section-subtitle" style={{ marginTop: '0.35rem' }}>
            You declined this transfer session. No files were downloaded or decrypted.
          </p>
        </div>
      )}
    </div>
  );
};

export default ReceivePage;
