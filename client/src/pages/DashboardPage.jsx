import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Clock,
  Lock,
  QrCode,
  RefreshCw,
  Send,
  ScanLine,
} from 'lucide-react';
import api from '../services/api.js';
import { getSocket } from '../services/socket.js';
import { useAuth } from '../context/AuthContext.jsx';
import {
  computeFileSha256,
  exportKeyToBase64Url,
  generateEncryptionKey,
} from '../utils/crypto.js';
import { formatBytes, sanitizeFileName, sendFilesOverChannel } from '../utils/fileChunker.js';
import { PeerConnectionManager } from '../utils/webrtc.js';
import FileDropzone from '../components/FileDropzone.jsx';
import QrShareModal from '../components/QrShareModal.jsx';
import QrScanner from '../components/QrScanner.jsx';
import TransferProgress from '../components/TransferProgress.jsx';

const DashboardPage = () => {
  const { user, token } = useAuth();

  const [activeMode, setActiveMode] = useState('send');
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [hashingState, setHashingState] = useState(null);
  const [error, setError] = useState('');

  // Active sender session state
  const [sessionId, setSessionId] = useState(null);
  const [shareUrl, setShareUrl] = useState('');
  const [showQrModal, setShowQrModal] = useState(false);
  const [peerStatus, setPeerStatus] = useState('Waiting for receiver…');
  const [transferStatus, setTransferStatus] = useState(null);
  const [connectionState, setConnectionState] = useState('');
  const [progress, setProgress] = useState(null);
  const [acknowledged, setAcknowledged] = useState(false);

  // Recent history logs from MongoDB
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  const peerManagerRef = useRef(null);
  const abortControllerRef = useRef(null);
  const activePayloadRef = useRef(null);

  const fetchHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const { data } = await api.get('/transfers');
      setHistory(data.transfers || []);
    } catch {
      // Non-fatal if history fetch fails
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchHistory();
  }, [fetchHistory]);

  // Real-time Transfer Logs synchronization across sender & receiver accounts
  useEffect(() => {
    if (!token) return undefined;
    const socket = getSocket(token);

    const onTransferLogUpdated = ({ transfer }) => {
      if (!transfer?.sessionId) return;
      setHistory((prev) => {
        const idx = prev.findIndex((item) => item.sessionId === transfer.sessionId);
        if (idx === -1) {
          return [transfer, ...prev].slice(0, 30);
        }
        const next = [...prev];
        next[idx] = transfer;
        return next;
      });
    };

    socket.on('transfer-log-updated', onTransferLogUpdated);
    return () => {
      socket.off('transfer-log-updated', onTransferLogUpdated);
    };
  }, [token]);

  const cleanupPeerSession = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (peerManagerRef.current) {
      peerManagerRef.current.destroy();
      peerManagerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cleanupPeerSession();
    };
  }, [cleanupPeerSession]);

  // Bind Socket.IO signaling listeners for the active sender session
  useEffect(() => {
    if (!sessionId || !token) return undefined;

    const socket = getSocket(token);

    const onPeerJoined = ({ peer }) => {
      setPeerStatus(`@${peer?.username || 'peer'} joined room`);
    };

    const onTransferAccepted = async ({ receiver }) => {
      setPeerStatus(`Accepted by @${receiver?.username || 'peer'}`);
      setTransferStatus('IN_PROGRESS');
      setShowQrModal(false);

      const payload = activePayloadRef.current;
      if (!payload) return;

      cleanupPeerSession();
      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      const manager = new PeerConnectionManager({
        socket,
        sessionId,
        role: 'sender',
        onStateChange: (state) => setConnectionState(state),
        onError: (err) => {
          setError(err.message);
          setTransferStatus('FAILED');
          socket.emit('transfer-failed', { sessionId, reason: err.message });
        },
        onDataChannel: (channel) => {
          channel.onopen = async () => {
            try {
              await sendFilesOverChannel({
                dataChannel: channel,
                fileEntries: payload.fileEntries,
                aesKey: payload.aesKey,
                onProgress: (metrics) => setProgress(metrics),
                signal: abortController.signal,
              });
              setPeerStatus('Stream complete — awaiting receiver ACK');
            } catch (err) {
              if (!abortController.signal.aborted) {
                setError(err.message);
                setTransferStatus('FAILED');
                socket.emit('transfer-failed', { sessionId, reason: err.message });
              }
            }
          };
        },
      });

      peerManagerRef.current = manager;

      try {
        await manager.initiateOffer();
      } catch (err) {
        setError(err.message);
        setTransferStatus('FAILED');
      }
    };

    const onTransferRejected = ({ reason }) => {
      setPeerStatus(reason || 'Declined by receiver');
      setTransferStatus('REJECTED');
      setShowQrModal(false);
      cleanupPeerSession();
      fetchHistory();
    };

    const onTransferAcknowledged = ({ status }) => {
      setTransferStatus(status);
      setAcknowledged(true);
      setPeerStatus('Receipt acknowledged');
      fetchHistory();
    };

    const onTransferFailed = ({ reason }) => {
      setError(reason || 'Transfer failed');
      setTransferStatus('FAILED');
      cleanupPeerSession();
      fetchHistory();
    };

    const onRoomError = ({ message }) => {
      setError(message);
    };

    socket.on('peer-joined', onPeerJoined);
    socket.on('transfer-accepted', onTransferAccepted);
    socket.on('transfer-rejected', onTransferRejected);
    socket.on('transfer-acknowledged', onTransferAcknowledged);
    socket.on('transfer-failed', onTransferFailed);
    socket.on('room-error', onRoomError);

    return () => {
      socket.off('peer-joined', onPeerJoined);
      socket.off('transfer-accepted', onTransferAccepted);
      socket.off('transfer-rejected', onTransferRejected);
      socket.off('transfer-acknowledged', onTransferAcknowledged);
      socket.off('transfer-failed', onTransferFailed);
      socket.off('room-error', onRoomError);
    };
  }, [sessionId, token, cleanupPeerSession, fetchHistory]);

  const handleAddFiles = (incoming) => {
    setError('');
    setSelectedFiles((prev) => {
      const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}:${f.lastModified}`));
      const unique = incoming.filter((f) => !existingKeys.has(`${f.name}:${f.size}:${f.lastModified}`));
      return [...prev, ...unique];
    });
  };

  const handleRemoveFile = (index) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleCreateSession = async () => {
    if (selectedFiles.length === 0) return;

    setError('');
    cleanupPeerSession();
    setAcknowledged(false);
    setProgress(null);
    setConnectionState('');

    try {
      const fileEntries = [];
      const metadataPayload = [];

      for (let i = 0; i < selectedFiles.length; i += 1) {
        const file = selectedFiles[i];
        setHashingState({
          fileName: file.name,
          index: i + 1,
          total: selectedFiles.length,
          percent: 0,
        });

        const sha256Hash = await computeFileSha256(file, (pct) => {
          setHashingState({
            fileName: file.name,
            index: i + 1,
            total: selectedFiles.length,
            percent: pct,
          });
        });

        fileEntries.push({ file, sha256Hash });
        metadataPayload.push({
          fileName: file.name,
          fileSize: file.size,
          mimeType: file.type || 'application/octet-stream',
          sha256Hash,
        });
      }

      setHashingState(null);

      // Generate ephemeral 256-bit AES-GCM key locally; server never receives it
      const aesKey = await generateEncryptionKey();
      const exportedKey = await exportKeyToBase64Url(aesKey);

      const { data } = await api.post('/transfers', { files: metadataPayload });
      const createdSessionId = data.transfer.sessionId;

      activePayloadRef.current = { fileEntries, aesKey };

      const socket = getSocket(token);
      socket.emit('join-room', { sessionId: createdSessionId, role: 'sender' });

      const generatedUrl = `${window.location.origin}/receive/${createdSessionId}#key=${exportedKey}`;
      setSessionId(createdSessionId);
      setShareUrl(generatedUrl);
      setTransferStatus('PENDING_ACCEPT');
      setPeerStatus('Waiting for receiver…');
      setShowQrModal(true);
      fetchHistory();
    } catch (err) {
      setHashingState(null);
      setError(err.response?.data?.message || err.message || 'Failed to prepare transfer session');
    }
  };

  const handleResetSession = () => {
    cleanupPeerSession();
    activePayloadRef.current = null;
    setSessionId(null);
    setShareUrl('');
    setShowQrModal(false);
    setTransferStatus(null);
    setProgress(null);
    setConnectionState('');
    setAcknowledged(false);
    setSelectedFiles([]);
    setError('');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '1rem',
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h1 style={{ fontSize: '1.45rem', fontWeight: 700, color: '#ECFDF5', letterSpacing: '-0.02em' }}>
            Encrypted P2P Workspace
          </h1>
          <p style={{ fontSize: '0.86rem', color: '#6B8E7B', marginTop: '0.2rem' }}>
            Zero server payload buffering. Direct browser-to-browser streaming over WebRTC.
          </p>
        </div>

        <div className="workspace-tabs" role="tablist" aria-label="Transfer mode">
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'send'}
            className={`workspace-tab ${activeMode === 'send' ? 'active' : ''}`}
            onClick={() => setActiveMode('send')}
          >
            <Send size={15} />
            <span>Send Files</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'receive'}
            className={`workspace-tab ${activeMode === 'receive' ? 'active' : ''}`}
            onClick={() => setActiveMode('receive')}
          >
            <ScanLine size={15} />
            <span>Receive Files</span>
          </button>
        </div>
      </div>

      <div className="two-pane-grid">
        {/* Left Pane: Send or Receive */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {activeMode === 'send' ? (
            <>
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
                <div className="section-header" style={{ marginBottom: 0 }}>
                  <div>
                    <h2 className="section-title">Select Payload</h2>
                    <p className="section-subtitle">
                      End-to-end encrypted direct peer-to-peer transfer
                    </p>
                  </div>
                  <span className="crypto-badge">
                    <Lock size={12} />
                    E2EE
                  </span>
                </div>

                <FileDropzone
                  files={selectedFiles}
                  onAddFiles={handleAddFiles}
                  onRemoveFile={handleRemoveFile}
                  disabled={Boolean(hashingState) || transferStatus === 'IN_PROGRESS'}
                />

                {hashingState && (
                  <div className="alert-info">
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', marginBottom: '0.4rem' }}>
                      <span>
                        Preparing integrity fingerprint ({hashingState.index}/{hashingState.total}): {hashingState.fileName}
                      </span>
                      <span className="mono">{hashingState.percent}%</span>
                    </div>
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${hashingState.percent}%` }} />
                    </div>
                  </div>
                )}

                {error && <div className="alert-error">{error}</div>}

                <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', justifyContent: 'space-between' }}>
                  {sessionId ? (
                    <>
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setShowQrModal(true)}
                      >
                        <QrCode size={16} />
                        <span>Show QR &amp; Share Link</span>
                      </button>

                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={handleResetSession}
                      >
                        <span>New Transfer</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={selectedFiles.length === 0 || Boolean(hashingState)}
                      onClick={handleCreateSession}
                      style={{ marginLeft: 'auto' }}
                    >
                      <QrCode size={16} />
                      <span>
                        {hashingState ? 'Hashing Payload…' : 'Create Encrypted Share Link'}
                      </span>
                    </button>
                  )}
                </div>
              </div>

              {sessionId && (
                <TransferProgress
                  role="sender"
                  progress={progress}
                  connectionState={connectionState}
                  status={transferStatus || 'PENDING_ACCEPT'}
                  acknowledged={acknowledged}
                />
              )}
            </>
          ) : (
            <div className="card">
              <QrScanner />
            </div>
          )}
        </div>

        {/* Right Pane: Recent Transfer Audit Logs */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div className="section-header" style={{ marginBottom: 0 }}>
            <div>
              <h2 className="section-title">Transfer Logs</h2>
              <p className="section-subtitle">Metadata &amp; ACK audit trail</p>
            </div>

            <button
              type="button"
              className="btn-secondary"
              onClick={fetchHistory}
              disabled={historyLoading}
              aria-label="Refresh transfer logs"
              style={{ padding: '0.45rem 0.65rem' }}
            >
              <RefreshCw size={14} />
            </button>
          </div>

          {history.length === 0 ? (
            <div
              style={{
                padding: '2rem 1rem',
                textAlign: 'center',
                color: '#6B8E7B',
                fontSize: '0.84rem',
                border: '1px dashed #1A2E23',
                borderRadius: '10px',
              }}
            >
              No transfer sessions recorded yet.
            </div>
          ) : (
            <div className="history-list">
              {history.map((item) => {
                const senderId = item.sender?._id || item.sender;
                const isSender = String(senderId) === String(user?.id);
                const peerUsername = isSender
                  ? item.receiver?.username
                  : item.sender?.username;
                const statusClass =
                  item.status === 'COMPLETED'
                    ? 'completed'
                    : item.status === 'REJECTED' || item.status === 'FAILED'
                      ? 'failed'
                      : '';

                return (
                  <div key={item.sessionId} className="history-item">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <span
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.3rem',
                          fontSize: '0.75rem',
                          color: '#86EFAC',
                        }}
                      >
                        {isSender ? <ArrowUpRight size={13} /> : <ArrowDownLeft size={13} />}
                        {isSender ? 'SENT' : 'RECEIVED'}
                        {peerUsername ? ` ${isSender ? 'TO' : 'FROM'} @${peerUsername}` : ''}
                        {' · '}
                        {item.files?.length || 0} {(item.files?.length || 0) === 1 ? 'FILE' : 'FILES'}
                      </span>

                      <span className={`status-pill ${statusClass}`}>{item.status}</span>
                    </div>

                    <p
                      style={{
                        fontSize: '0.84rem',
                        color: '#ECFDF5',
                        fontWeight: 500,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {sanitizeFileName(item.files?.[0]?.fileName || 'Unnamed payload')}
                      {item.files?.length > 1 ? ` +${item.files.length - 1} more` : ''}
                    </p>

                    <div
                      className="mono"
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        fontSize: '0.72rem',
                        color: '#6B8E7B',
                      }}
                    >
                      <span>{formatBytes(item.totalSize)}</span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                        <Clock size={11} />
                        {new Date(item.createdAt).toLocaleDateString()}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {showQrModal && (
        <QrShareModal
          shareUrl={shareUrl}
          sessionId={sessionId}
          peerStatus={peerStatus}
          onClose={() => setShowQrModal(false)}
        />
      )}
    </div>
  );
};

export default DashboardPage;
