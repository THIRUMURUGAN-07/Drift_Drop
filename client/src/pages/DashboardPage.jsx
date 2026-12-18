import { Suspense, lazy, useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Clock,
  Lock,
  QrCode,
  Radio,
  RefreshCw,
  ScanLine,
  Send,
  Users,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { useTransfer } from '../context/TransferContext.jsx';
import { formatBytes } from '../utils/fileChunker.js';
import FileDropzone from '../components/FileDropzone.jsx';
import QrShareModal from '../components/QrShareModal.jsx';
import TransferProgress from '../components/TransferProgress.jsx';
import AcceptPrompt from '../components/AcceptPrompt.jsx';
import FriendsPanel from '../components/FriendsPanel.jsx';

const QrScanner = lazy(() => import('../components/QrScanner.jsx'));

const MODE_LABELS = {
  QR_LINK: 'QR / LINK',
  ROOM_CODE: 'ROOM CODE',
  FRIEND_DIRECT: 'FRIEND DIRECT',
};

const DashboardPage = () => {
  const { user } = useAuth();
  const navigate = useNavigate();

  const {
    history,
    historyLoading,
    fetchHistory,
    friends,
    incomingRequests,
    sessionId,
    roomRole,
    batchDirection,
    roomCode,
    peerUsername,
    roomHashFragment,
    shareUrl,
    showQrModal,
    setShowQrModal,
    transfer,
    peerStatus,
    stage,
    status,
    pausedBy,
    connectionState,
    connectionRoute,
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
    pauseActiveTransfer,
    resumeActiveTransfer,
    cancelActiveTransfer,
    acknowledgeReceipt,
    sendNewBatchInRoom,
    closeAndLeaveRoom,
  } = useTransfer();

  const [activeMode, setActiveMode] = useState('send');
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [expandedRoomId, setExpandedRoomId] = useState(null);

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

    if (sessionId && (Boolean(peerUsername) || connectionState === 'connected' || transfer?.isLocked)) {
      await sendNewBatchInRoom(selectedFiles);
      setSelectedFiles([]);
      return;
    }

    const createdId = await createRoomSession(selectedFiles);
    setSelectedFiles([]);
    if (createdId) {
      navigate(`/room/${createdId}`);
    }
  };

  const openActiveRoomView = () => {
    if (!sessionId) return;
    if (roomRole === 'receiver') {
      navigate(`/receive/${sessionId}${roomHashFragment || ''}`);
    } else {
      navigate(`/room/${sessionId}`);
    }
  };

  const isStreamingBusy =
    Boolean(hashingState) ||
    stage === 'connecting_tunnel' ||
    stage === 'streaming' ||
    stage === 'awaiting_approval' ||
    status === 'PAUSED';

  const canSendInRoom =
    Boolean(sessionId) &&
    (Boolean(peerUsername) ||
      connectionState === 'connected' ||
      transfer?.isLocked ||
      stage === 'ready') &&
    !isStreamingBusy &&
    !incomingBatchPending;

  const onlineFriendsCount = friends.filter((f) => f.isOnline).length;
  const friendsBadgeText =
    incomingRequests.length > 0
      ? `${incomingRequests.length} req`
      : onlineFriendsCount > 0
        ? `${onlineFriendsCount} on`
        : '';

  let pct = '0.0';
  if (status === 'COMPLETED' || stage === 'completed') {
    pct = '100';
  } else if (progress?.totalBytes > 0) {
    pct = Math.min(99.9, (progress.bytesTransferred / progress.totalBytes) * 100).toFixed(1);
  }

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

      {/* Pinned Active Room Banner */}
      {sessionId && (
        <div className="active-session-banner">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.85rem', flexWrap: 'wrap' }}>
            <span className="crypto-badge">
              <Radio size={13} />
              Inside Room · {sessionId.slice(0, 8)}…
            </span>
            <span className="mono" style={{ fontSize: '0.82rem', color: '#1A324A', fontWeight: 600 }}>
              {peerUsername ? `Connected with @${peerUsername}` : peerStatus} · {status}
              {status !== 'READY' ? ` (${pct}%)` : ''}
              {progress?.speedMBps && status === 'IN_PROGRESS' ? ` · ${progress.speedMBps.toFixed(2)} MB/s` : ''}
            </span>
          </div>

          <div style={{ display: 'flex', gap: '0.55rem', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn-primary"
              onClick={openActiveRoomView}
              style={{ padding: '0.45rem 0.9rem', fontSize: '0.8rem' }}
            >
              <span>Open Room</span>
              <ArrowRight size={14} />
            </button>

            {(stage === 'streaming' || stage === 'connecting_tunnel' || status === 'PAUSED') && (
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
              <span>{roomRole === 'sender' ? 'Close Room' : 'Leave Room'}</span>
            </button>
          </div>
        </div>
      )}

      {incomingBatchPending && transfer && (
        <AcceptPrompt
          transfer={transfer}
          hasDecryptionKey={hasDecryptionKey || Boolean(sessionId)}
          onAccept={acceptIncomingTransfer}
          onDecline={declineIncomingTransfer}
          busy={acceptBusy}
        />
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
          <h1 style={{ fontSize: '1.45rem', fontWeight: 700, color: '#080E1E', letterSpacing: '-0.02em' }}>
            Encrypted P2P Workspace
          </h1>
          <p style={{ fontSize: '0.86rem', color: '#2E4F6E', marginTop: '0.2rem' }}>
            Zero server payload buffering. Direct browser-to-browser streaming.
          </p>
        </div>

        <div className="workspace-tabs" role="tablist" aria-label="Workspace mode">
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
          <button
            type="button"
            role="tab"
            aria-selected={activeMode === 'friends'}
            className={`workspace-tab ${activeMode === 'friends' ? 'active' : ''}`}
            onClick={() => setActiveMode('friends')}
          >
            <Users size={15} />
            <span>Friends{friendsBadgeText ? ` (${friendsBadgeText})` : ''}</span>
          </button>
        </div>
      </div>

      <div className="two-pane-grid">
        {/* Left Pane */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          {activeMode === 'send' ? (
            <>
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
                    {sessionId && (shareUrl || roomCode) && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setShowQrModal(true)}
                      >
                        <QrCode size={16} />
                        <span>Show QR &amp; Code</span>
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

              {error && sessionId && !canSendInRoom && <div className="alert-error">{error}</div>}

              {sessionId && !incomingBatchPending && stage !== 'idle' && (
                <TransferProgress
                  direction={batchDirection || 'outgoing'}
                  stage={stage}
                  progress={progress}
                  connectionState={connectionState}
                  connectionRoute={connectionRoute}
                  status={status}
                  pausedBy={pausedBy}
                  verificationResults={verificationResults}
                  acknowledged={acknowledged}
                  onAcknowledge={acknowledgeReceipt}
                  ackBusy={ackBusy}
                  onPause={pauseActiveTransfer}
                  onResume={resumeActiveTransfer}
                  onCancel={cancelActiveTransfer}
                  watchdogAlert={watchdogAlert}
                  logs={logs}
                />
              )}
            </>
          ) : activeMode === 'receive' ? (
            <div className="card">
              <Suspense
                fallback={
                  <p className="mono" style={{ color: '#2E4F6E', padding: '2rem', textAlign: 'center' }}>
                    LOADING SCANNER…
                  </p>
                }
              >
                <QrScanner />
              </Suspense>
            </div>
          ) : (
            <FriendsPanel />
          )}
        </div>

        {/* Right Pane: Room-Based Logs */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div className="section-header" style={{ marginBottom: 0 }}>
            <div>
              <h2 className="section-title">Room Logs</h2>
              <p className="section-subtitle">One summary record per paired room</p>
            </div>

            <button
              type="button"
              className="btn-secondary"
              onClick={fetchHistory}
              disabled={historyLoading}
              aria-label="Refresh room logs"
              style={{ padding: '0.45rem 0.65rem' }}
            >
              <RefreshCw size={14} />
            </button>
          </div>

          {history.length === 0 ? (
            <div
              className="card-elevated"
              style={{
                padding: '2rem 1rem',
                textAlign: 'center',
                color: '#2E4F6E',
                fontSize: '0.84rem',
              }}
            >
              No room sessions recorded yet.
            </div>
          ) : (
            <div className="history-list">
              {history.map((roomItem) => {
                const hostId = roomItem.host?._id || roomItem.host;
                const isHost = String(hostId) === String(user?.id);
                const peerName = isHost ? roomItem.guest?.username : roomItem.host?.username;
                const statusClass =
                  roomItem.status === 'COMPLETED' || roomItem.status === 'CLOSED'
                    ? 'completed'
                    : roomItem.status === 'CANCELLED'
                      ? 'failed'
                      : 'active';

                const isExpanded = expandedRoomId === roomItem.roomId;
                const batches = Array.isArray(roomItem.batches) ? roomItem.batches : [];

                return (
                  <div
                    key={roomItem.roomId}
                    className="history-item"
                    style={{ cursor: batches.length > 0 ? 'pointer' : 'default' }}
                    onClick={() => {
                      if (batches.length > 0) {
                        setExpandedRoomId((prev) =>
                          prev === roomItem.roomId ? null : roomItem.roomId
                        );
                      }
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                      <span className="mono" style={{ fontSize: '0.73rem', color: '#2E4F6E', fontWeight: 600 }}>
                        ROOM {roomItem.roomId?.slice(0, 8)} ·{' '}
                        {MODE_LABELS[roomItem.connectionMode] || roomItem.connectionMode}
                      </span>
                      <span className={`status-pill ${statusClass}`}>{roomItem.status}</span>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem' }}>
                      <p style={{ fontSize: '0.86rem', color: '#080E1E', fontWeight: 700 }}>
                        {peerName ? `Paired with @${peerName}` : 'Waiting for peer'}
                      </p>
                      {batches.length > 0 && (
                        <span style={{ color: '#2E4F6E', display: 'inline-flex', alignItems: 'center', gap: '0.2rem', fontSize: '0.72rem' }} className="mono">
                          {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                          {batches.length} {batches.length === 1 ? 'batch' : 'batches'}
                        </span>
                      )}
                    </div>

                    <div
                      className="mono"
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: '0.5rem',
                        flexWrap: 'wrap',
                        fontSize: '0.72rem',
                        color: '#2E4F6E',
                      }}
                    >
                      <span>
                        {roomItem.totalBatches || 0} batches · {roomItem.totalFiles || 0} files ·{' '}
                        {formatBytes(roomItem.totalBytes || 0)}
                      </span>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
                        <Clock size={11} />
                        {new Date(roomItem.closedAt || roomItem.openedAt || roomItem.createdAt).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                    </div>

                    {isExpanded && batches.length > 0 && (
                      <div
                        style={{
                          marginTop: '0.45rem',
                          paddingTop: '0.45rem',
                          borderTop: '1px solid rgba(15, 23, 42, 0.08)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.35rem',
                        }}
                      >
                        {batches.map((b, idx) => (
                          <div
                            key={`${b.batchId}-${idx}`}
                            className="mono"
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              fontSize: '0.71rem',
                              color: '#1A324A',
                              gap: '0.5rem',
                            }}
                          >
                            <span>
                              @{b.sender?.username || '?'} → @{b.receiver?.username || '?'} ·{' '}
                              {b.fileCount} files ({formatBytes(b.totalBytes)})
                            </span>
                            <span style={{ color: b.status === 'COMPLETED' ? '#080E1E' : '#991B1B', fontWeight: 700 }}>
                              {b.status}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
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
          roomCode={roomCode}
          sessionId={sessionId}
          peerStatus={peerStatus}
          onClose={() => setShowQrModal(false)}
        />
      )}
    </div>
  );
};

export default DashboardPage;
