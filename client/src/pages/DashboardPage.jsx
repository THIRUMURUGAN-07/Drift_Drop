import { useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  Clock,
  Lock,
  QrCode,
  Radio,
  RefreshCw,
  ScanLine,
  Send,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { useTransfer } from '../context/TransferContext.jsx';
import { formatBytes, sanitizeFileName } from '../utils/fileChunker.js';
import FileDropzone from '../components/FileDropzone.jsx';
import QrShareModal from '../components/QrShareModal.jsx';
import QrScanner from '../components/QrScanner.jsx';
import TransferProgress from '../components/TransferProgress.jsx';
import AcceptPrompt from '../components/AcceptPrompt.jsx';

const DashboardPage = () => {
  const { user } = useAuth();
  const navigate = useNavigate();

  const {
    history,
    historyLoading,
    fetchHistory,
    sessionId,
    roomRole,
    batchDirection,
    shareUrl,
    showQrModal,
    setShowQrModal,
    transfer,
    peerStatus,
    stage,
    status,
    connectionState,
    hashingState,
    progress,
    verificationResults,
    acknowledged,
    ackBusy,
    acceptBusy,
    incomingBatchPending,
    hasDecryptionKey,
    watchdogAlert,
    roomClosedNotice,
    setRoomClosedNotice,
    error,
    logs,
    createRoomSession,
    acceptIncomingTransfer,
    declineIncomingTransfer,
    cancelActiveTransfer,
    acknowledgeReceipt,
    sendNewBatchInRoom,
    closeAndLeaveRoom,
  } = useTransfer();

  const [activeMode, setActiveMode] = useState('send');
  const [selectedFiles, setSelectedFiles] = useState([]);

  const handleAddFiles = useCallback((incoming) => {
    setSelectedFiles((prev) => {
      const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}:${f.lastModified}`));
      const unique = incoming.filter((f) => !existingKeys.has(`${f.name}:${f.size}:${f.lastModified}`));
      return [...prev, ...unique];
    });
  }, []);

  const handleRemoveFile = (index) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleStartOrSendBatch = async () => {
    if (selectedFiles.length === 0) return;

    if (sessionId && (connectionState === 'connected' || transfer?.isLocked)) {
      await sendNewBatchInRoom(selectedFiles);
      setSelectedFiles([]);
      return;
    }

    await createRoomSession(selectedFiles);
    setSelectedFiles([]);
  };

  const isStreamingBusy =
    Boolean(hashingState) || stage === 'connecting_tunnel' || stage === 'streaming';

  const canSendInRoom =
    Boolean(sessionId) &&
    (connectionState === 'connected' || transfer?.isLocked) &&
    !isStreamingBusy &&
    !incomingBatchPending;

  const pct =
    status === 'COMPLETED'
      ? 100
      : progress?.totalBytes > 0
        ? Math.min(99.9, (progress.bytesTransferred / progress.totalBytes) * 100).toFixed(1)
        : '0.0';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
      {roomClosedNotice && !sessionId && (
        <div className="alert-info" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem' }}>
          <span>{roomClosedNotice}</span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setRoomClosedNotice('')}
            style={{ padding: '0.3rem 0.65rem', fontSize: '0.76rem' }}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Pinned Active Session Banner for persistent workspace navigation */}
      {sessionId && (
        <div className="active-session-banner">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
            <span className="crypto-badge">
              <Radio size={13} />
              ACTIVE ROOM · {sessionId.slice(0, 8)}…
            </span>
            <span className="mono" style={{ fontSize: '0.82rem', color: '#A3A3A3' }}>
              {peerStatus} · {status} ({pct}%)
              {progress?.speedMBps ? ` · ${progress.speedMBps.toFixed(2)} MB/s` : ''}
            </span>
          </div>

          <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
            {roomRole === 'receiver' && (
              <button
                type="button"
                className="btn-primary"
                onClick={() => navigate(`/receive/${sessionId}${window.location.hash}`)}
                style={{ padding: '0.45rem 0.85rem', fontSize: '0.8rem' }}
              >
                <span>Open Room View</span>
                <ArrowRight size={14} />
              </button>
            )}
            {(stage === 'streaming' || stage === 'connecting_tunnel') && (
              <button
                type="button"
                className="btn-danger"
                onClick={cancelActiveTransfer}
                style={{ padding: '0.45rem 0.85rem', fontSize: '0.8rem' }}
              >
                <XCircle size={14} />
                <span>Cancel</span>
              </button>
            )}
            <button
              type="button"
              className="btn-secondary"
              onClick={closeAndLeaveRoom}
              style={{ padding: '0.45rem 0.85rem', fontSize: '0.8rem' }}
            >
              <span>Close Room</span>
            </button>
          </div>
        </div>
      )}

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
          <h1 style={{ fontSize: '1.45rem', fontWeight: 700, color: '#FFFFFF', letterSpacing: '-0.02em' }}>
            Encrypted P2P Workspace
          </h1>
          <p style={{ fontSize: '0.86rem', color: '#737373', marginTop: '0.2rem' }}>
            Zero server payload buffering. Direct browser-to-browser streaming.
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
        {/* Left Pane: Send / Active Room / Receive */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {activeMode === 'send' ? (
            <>
              {incomingBatchPending && transfer && (
                <AcceptPrompt
                  transfer={transfer}
                  hasDecryptionKey={hasDecryptionKey || Boolean(sessionId)}
                  onAccept={acceptIncomingTransfer}
                  onDecline={declineIncomingTransfer}
                  busy={acceptBusy}
                />
              )}

              {(!sessionId || canSendInRoom) && (
                <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
                  <div className="section-header" style={{ marginBottom: 0 }}>
                    <div>
                      <h2 className="section-title">
                        {sessionId ? 'Send Another Batch in This Room' : 'Select Payload'}
                      </h2>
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
                    disabled={isStreamingBusy}
                  />

                  {hashingState && (
                    <div className="alert-info">
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', marginBottom: '0.4rem' }}>
                        <span>
                          Preparing integrity fingerprint ({hashingState.index}/{hashingState.total}):{' '}
                          {hashingState.fileName}
                        </span>
                        <span className="mono">{hashingState.percent}%</span>
                      </div>
                      <div className="progress-track">
                        <div className="progress-fill" style={{ width: `${hashingState.percent}%` }} />
                      </div>
                    </div>
                  )}

                  {error && <div className="alert-error">{error}</div>}

                  <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    {sessionId && shareUrl && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setShowQrModal(true)}
                      >
                        <QrCode size={16} />
                        <span>Show QR &amp; Share Link</span>
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn-primary"
                      disabled={selectedFiles.length === 0 || isStreamingBusy}
                      onClick={handleStartOrSendBatch}
                    >
                      {sessionId ? <Send size={16} /> : <QrCode size={16} />}
                      <span>
                        {hashingState
                          ? 'Preparing Payload…'
                          : sessionId
                            ? 'Send Batch in Active Room'
                            : 'Create Encrypted Share Link'}
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {!canSendInRoom && sessionId && !incomingBatchPending && (
                <div className="card" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
                  <div>
                    <p style={{ fontWeight: 600, color: '#FFFFFF', fontSize: '0.94rem' }}>
                      Active Room Session
                    </p>
                    <p style={{ fontSize: '0.82rem', color: '#737373' }}>{peerStatus}</p>
                  </div>
                  <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
                    {shareUrl && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setShowQrModal(true)}
                      >
                        <QrCode size={16} />
                        <span>Show QR &amp; Share Link</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={closeAndLeaveRoom}
                    >
                      <span>Close Room</span>
                    </button>
                  </div>
                </div>
              )}

              {error && sessionId && !canSendInRoom && <div className="alert-error">{error}</div>}

              {sessionId && !incomingBatchPending && (
                <TransferProgress
                  direction={batchDirection || 'outgoing'}
                  stage={stage}
                  progress={progress}
                  connectionState={connectionState}
                  status={status}
                  verificationResults={verificationResults}
                  acknowledged={acknowledged}
                  onAcknowledge={acknowledgeReceipt}
                  ackBusy={ackBusy}
                  onCancel={cancelActiveTransfer}
                  watchdogAlert={watchdogAlert}
                  logs={logs}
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
                color: '#737373',
                fontSize: '0.84rem',
                border: '1px dashed #262626',
                borderRadius: '8px',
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
                    : item.status === 'REJECTED' ||
                        item.status === 'FAILED' ||
                        item.status === 'CANCELLED'
                      ? 'failed'
                      : 'active';

                return (
                  <div key={item.sessionId} className="history-item">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <span
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.3rem',
                          fontSize: '0.73rem',
                          color: '#A3A3A3',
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
                        color: '#FFFFFF',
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
                        color: '#737373',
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
