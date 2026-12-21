import { Suspense, lazy, useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Lock,
  QrCode,
  Radio,
  RefreshCw,
  ScanLine,
  Send,
  Trash2,
  Users,
  XCircle,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { useTransfer, useTransferProgress } from '../context/TransferContext.jsx';
import { formatBytes, formatDuration, sanitizeFileName } from '../utils/fileChunker.js';
import FileDropzone from '../components/FileDropzone.jsx';
import QrShareModal from '../components/QrShareModal.jsx';
import TransferProgress from '../components/TransferProgress.jsx';
import AcceptPrompt from '../components/AcceptPrompt.jsx';
import FriendsPanel from '../components/FriendsPanel.jsx';

const QrScanner = lazy(() => import('../components/QrScanner.jsx'));

const MODE_LABELS = {
  QR_LINK: 'QR / Share Link',
  ROOM_CODE: 'Room Code',
  FRIEND_DIRECT: 'Friend Direct',
};

const FILE_STATUS_LABELS = {
  COMPLETED: 'Verified',
  CANCELLED: 'Cancelled',
  FAILED: 'Failed',
  REJECTED: 'Rejected',
  PENDING: 'Pending',
};

const formatCompactDateTime = (rawDate) => {
  if (!rawDate) return 'Still Open';
  const d = new Date(rawDate);
  if (Number.isNaN(d.getTime())) return '--';
  const now = new Date();
  const isToday =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();

  const timeStr = d
    .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true })
    .toLowerCase();
  if (isToday) return timeStr;

  const dateStr = d.toLocaleDateString([], { day: 'numeric', month: 'short' });
  return `${dateStr} · ${timeStr}`;
};

const getExtBadge = (fileName) => {
  const parts = String(fileName || '').split('.');
  if (parts.length < 2) return 'BIN';
  return parts.pop().slice(0, 5).toUpperCase();
};

const ActiveRoomBannerMeta = ({ peerUsername, peerStatus, status, stage, connectionState }) => {
  const progress = useTransferProgress();
  const isDisconnected = connectionState === 'failed' || connectionState === 'disconnected';
  const badgeStatus =
    isDisconnected && status === 'IN_PROGRESS'
      ? 'CONNECTION LOST'
      : status;

  let pct = '0.0';
  if (status === 'COMPLETED' || stage === 'completed') {
    pct = '100';
  } else if (progress?.totalBytes > 0) {
    pct = Math.min(99.9, (progress.bytesTransferred / progress.totalBytes) * 100).toFixed(1);
  }

  return (
    <span className="mono" style={{ fontSize: '0.82rem', color: '#252A36', fontWeight: 600 }}>
      {peerUsername ? `Connected with @${peerUsername}` : peerStatus} · {badgeStatus}
      {status !== 'READY' ? ` (${pct}%)` : ''}
      {progress?.speedMBps && status === 'IN_PROGRESS' && !isDisconnected
        ? ` · ${progress.speedMBps.toFixed(2)} MB/s`
        : ''}
    </span>
  );
};

const LiveDashboardProgress = (props) => {
  const progress = useTransferProgress();
  return <TransferProgress {...props} progress={progress} />;
};

const DashboardPage = () => {
  const { user } = useAuth();
  const navigate = useNavigate();

  const {
    history,
    historyLoading,
    fetchHistory,
    deleteRoomLog,
    clearAllRoomLogs,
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
    relayConfigured,
    retryPeerConnection,
    hashingState,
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
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const [logError, setLogError] = useState('');
  const [copiedRoomId, setCopiedRoomId] = useState(null);

  const handleCopyRoomId = async (e, idToCopy) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(idToCopy);
      setCopiedRoomId(idToCopy);
      setTimeout(() => setCopiedRoomId((prev) => (prev === idToCopy ? null : prev)), 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleConfirmDelete = async (e, idToDelete) => {
    e.stopPropagation();
    setLogError('');
    setDeletingId(idToDelete);
    const res = await deleteRoomLog(idToDelete);
    setDeletingId(null);
    setConfirmDeleteId(null);
    if (!res?.ok && res?.message) {
      setLogError(res.message);
    }
    if (res?.ok && expandedRoomId === idToDelete) {
      setExpandedRoomId(null);
    }
  };

  const handleConfirmClearAll = async () => {
    setLogError('');
    setClearingAll(true);
    const res = await clearAllRoomLogs();
    setClearingAll(false);
    setConfirmClearAll(false);
    if (!res?.ok && res?.message) {
      setLogError(res.message);
    } else if (res?.ok) {
      setExpandedRoomId(null);
      setConfirmDeleteId(null);
    }
  };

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
            <ActiveRoomBannerMeta
              peerUsername={peerUsername}
              peerStatus={peerStatus}
              status={status}
              stage={stage}
              connectionState={connectionState}
            />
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
          <p style={{ fontSize: '0.86rem', color: '#4E4B4B', marginTop: '0.2rem' }}>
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
                <LiveDashboardProgress
                  direction={batchDirection || 'outgoing'}
                  stage={stage}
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
                  onRetryConnection={retryPeerConnection}
                  relayConfigured={relayConfigured}
                  watchdogAlert={watchdogAlert}
                  logs={logs}
                />
              )}
            </>
          ) : activeMode === 'receive' ? (
            <div className="card">
              <Suspense
                fallback={
                  <p className="mono" style={{ color: '#4E4B4B', padding: '2rem', textAlign: 'center' }}>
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

        {/* Right Pane: Expandable Room-Based Logs */}
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
          <div className="section-header" style={{ marginBottom: 0 }}>
            <div>
              <h2 className="section-title">Room Logs</h2>
              <p className="section-subtitle">One summary record per paired room</p>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
              {history.length >= 2 && !confirmClearAll && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setConfirmClearAll(true)}
                  style={{ padding: '0.42rem 0.8rem', fontSize: '0.74rem' }}
                >
                  <Trash2 size={12} />
                  <span>Clear All</span>
                </button>
              )}

              {history.length >= 2 && confirmClearAll && (
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                  <button
                    type="button"
                    className="btn-danger"
                    onClick={handleConfirmClearAll}
                    disabled={clearingAll}
                    style={{ padding: '0.38rem 0.75rem', fontSize: '0.74rem' }}
                  >
                    <span>{clearingAll ? 'Clearing…' : 'Confirm Clear'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => setConfirmClearAll(false)}
                    disabled={clearingAll}
                    style={{ padding: '0.38rem 0.72rem', fontSize: '0.74rem' }}
                  >
                    Cancel
                  </button>
                </div>
              )}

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
          </div>

          {logError && <div className="alert-error">{logError}</div>}

          {history.length === 0 ? (
            <div
              className="card-elevated"
              style={{
                padding: '2rem 1rem',
                textAlign: 'center',
                color: '#4E4B4B',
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
                const isActiveRoom = roomItem.status === 'WAITING' || roomItem.status === 'ACTIVE';
                const statusClass =
                  roomItem.status === 'COMPLETED' || roomItem.status === 'CLOSED'
                    ? 'completed'
                    : roomItem.status === 'CANCELLED'
                      ? 'failed'
                      : 'active';

                const isExpanded = expandedRoomId === roomItem.roomId;
                const isConfirmingDelete = confirmDeleteId === roomItem.roomId;
                const batches = Array.isArray(roomItem.batches) ? roomItem.batches : [];

                const openedMs = new Date(roomItem.openedAt || roomItem.createdAt).getTime();
                const closedMs = roomItem.closedAt ? new Date(roomItem.closedAt).getTime() : null;
                const durationText =
                  closedMs && Number.isFinite(openedMs)
                    ? formatDuration(Math.max(0, (closedMs - openedMs) / 1000))
                    : 'Active';

                return (
                  <div
                    key={roomItem.roomId}
                    className="history-item"
                    style={{ cursor: 'pointer' }}
                    onClick={() => setExpandedRoomId((prev) => (prev === roomItem.roomId ? null : roomItem.roomId))}
                  >
                    {/* Collapsed Summary Row */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                      <div style={{ minWidth: 0 }}>
                        <p style={{ fontSize: '0.88rem', color: '#080E1E', fontWeight: 700 }}>
                          {peerName ? `@${peerName}` : 'Waiting for peer'}
                        </p>
                        <p className="mono" style={{ fontSize: '0.72rem', color: '#4E4B4B', display: 'inline-flex', alignItems: 'center', gap: '0.28rem', marginTop: '0.1rem' }}>
                          <Clock size={11} />
                          <span>{formatCompactDateTime(roomItem.closedAt || roomItem.openedAt || roomItem.createdAt)}</span>
                          <span>· {roomItem.totalBatches || 0}b / {roomItem.totalFiles || 0}f</span>
                        </p>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexShrink: 0 }}>
                        <span className={`status-pill ${statusClass}`}>{roomItem.status}</span>

                        <button
                          type="button"
                          className="btn-secondary"
                          aria-label={isExpanded ? 'Collapse room details' : 'Expand room details'}
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedRoomId((prev) => (prev === roomItem.roomId ? null : roomItem.roomId));
                          }}
                          style={{ padding: '0.32rem 0.48rem' }}
                        >
                          <ChevronDown
                            size={13}
                            style={{
                              transform: isExpanded ? 'rotate(180deg)' : 'rotate(0deg)',
                              transition: 'transform 0.15s ease',
                            }}
                          />
                        </button>

                        {!isConfirmingDelete && (
                          <button
                            type="button"
                            className="btn-secondary"
                            title="Delete room log"
                            aria-label={`Delete log for room ${roomItem.roomId}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setLogError('');
                              setConfirmDeleteId(roomItem.roomId);
                            }}
                            style={{ padding: '0.32rem 0.48rem' }}
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Inline Delete Confirm */}
                    {isConfirmingDelete && (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                          marginTop: '0.5rem',
                          paddingTop: '0.5rem',
                          borderTop: '1px solid rgba(8, 14, 30, 0.08)',
                          flexWrap: 'wrap',
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="mono" style={{ fontSize: '0.72rem', color: '#991B1B', fontWeight: 600 }}>
                          {isActiveRoom
                            ? 'Removes log only — active room stays open'
                            : 'Remove this room log from your list?'}
                        </span>
                        <div style={{ display: 'flex', gap: '0.4rem' }}>
                          <button
                            type="button"
                            className="btn-danger"
                            disabled={deletingId === roomItem.roomId}
                            onClick={(e) => handleConfirmDelete(e, roomItem.roomId)}
                            style={{ padding: '0.3rem 0.72rem', fontSize: '0.74rem' }}
                          >
                            {deletingId === roomItem.roomId ? 'Deleting…' : 'Delete'}
                          </button>
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={deletingId === roomItem.roomId}
                            onClick={(e) => {
                              e.stopPropagation();
                              setConfirmDeleteId(null);
                            }}
                            style={{ padding: '0.3rem 0.72rem', fontSize: '0.74rem' }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Expanded Dropdown Inside Recessed #CECCCC Inner Well */}
                    {isExpanded && (
                      <div
                        className="card-elevated"
                        style={{
                          marginTop: '0.6rem',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.75rem',
                          padding: '0.9rem',
                        }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {/* Room Details Grid */}
                        <div
                          className="mono"
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                            gap: '0.55rem',
                            fontSize: '0.72rem',
                            color: '#252A36',
                          }}
                        >
                          <div>
                            <span style={{ color: '#4E4B4B', display: 'block', fontSize: '0.66rem' }}>ROOM ID</span>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontWeight: 600, color: '#080E1E' }}>
                              {roomItem.roomId?.slice(0, 8)}…
                              <button
                                type="button"
                                className="btn-secondary"
                                onClick={(e) => handleCopyRoomId(e, roomItem.roomId)}
                                style={{ padding: '0.16rem 0.42rem', fontSize: '0.66rem' }}
                              >
                                {copiedRoomId === roomItem.roomId ? <Check size={10} /> : <Copy size={10} />}
                                <span>{copiedRoomId === roomItem.roomId ? 'Copied' : 'Copy'}</span>
                              </button>
                            </span>
                          </div>

                          <div>
                            <span style={{ color: '#4E4B4B', display: 'block', fontSize: '0.66rem' }}>METHOD</span>
                            <span style={{ fontWeight: 600, color: '#080E1E' }}>
                              {MODE_LABELS[roomItem.connectionMode] || roomItem.connectionMode}
                            </span>
                          </div>

                          <div>
                            <span style={{ color: '#4E4B4B', display: 'block', fontSize: '0.66rem' }}>PEER &amp; ROLE</span>
                            <span style={{ fontWeight: 600, color: '#080E1E' }}>
                              {peerName ? `@${peerName}` : 'Unpaired'} ({isHost ? 'Host' : 'Peer'})
                            </span>
                          </div>

                          <div>
                            <span style={{ color: '#4E4B4B', display: 'block', fontSize: '0.66rem' }}>OPENED</span>
                            <span style={{ fontWeight: 600, color: '#080E1E' }}>
                              {formatCompactDateTime(roomItem.openedAt || roomItem.createdAt)}
                            </span>
                          </div>

                          <div>
                            <span style={{ color: '#4E4B4B', display: 'block', fontSize: '0.66rem' }}>CLOSED</span>
                            <span style={{ fontWeight: 600, color: '#080E1E' }}>
                              {roomItem.closedAt ? formatCompactDateTime(roomItem.closedAt) : 'Still Open'}
                            </span>
                          </div>

                          <div>
                            <span style={{ color: '#4E4B4B', display: 'block', fontSize: '0.66rem' }}>DURATION &amp; TOTALS</span>
                            <span style={{ fontWeight: 600, color: '#080E1E' }}>
                              {durationText} · {roomItem.totalBatches || 0}b · {roomItem.totalFiles || 0}f · {formatBytes(roomItem.totalBytes || 0)}
                            </span>
                          </div>
                        </div>

                        {/* Chronological Batch & File Breakdown */}
                        {batches.length === 0 ? (
                          <p className="mono" style={{ fontSize: '0.72rem', color: '#4E4B4B' }}>
                            No file batches transferred in this room yet.
                          </p>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
                            {batches.map((b, idx) => {
                              const senderId = b.sender?._id || b.sender;
                              const sentByMe = String(senderId) === String(user?.id);
                              const batchSenderName = b.sender?.username || b.senderUsername || peerName || 'peer';
                              const batchReceiverName = b.receiver?.username || b.receiverUsername || peerName || 'peer';
                              const directionLabel = sentByMe
                                ? `You → @${batchReceiverName}`
                                : `@${batchSenderName} → You`;
                              const batchFiles = Array.isArray(b.files) ? b.files : [];

                              return (
                                <div
                                  key={`${b.batchId}-${idx}`}
                                  style={{
                                    paddingTop: '0.5rem',
                                    borderTop: '1px solid rgba(8, 14, 30, 0.1)',
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: '0.35rem',
                                  }}
                                >
                                  <div
                                    className="mono"
                                    style={{
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      alignItems: 'center',
                                      gap: '0.45rem',
                                      flexWrap: 'wrap',
                                      fontSize: '0.71rem',
                                      color: '#080E1E',
                                      fontWeight: 700,
                                    }}
                                  >
                                    <span>
                                      Batch {idx + 1} · {directionLabel}
                                    </span>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                                      <span style={{ color: '#4E4B4B', fontWeight: 500 }}>
                                        {formatCompactDateTime(b.completedAt || b.startedAt)}
                                      </span>
                                      <span
                                        className={`status-pill ${
                                          b.status === 'COMPLETED' ? 'completed' : 'failed'
                                        }`}
                                        style={{ padding: '0.12rem 0.52rem', fontSize: '0.65rem' }}
                                      >
                                        {FILE_STATUS_LABELS[b.status] || b.status}
                                      </span>
                                    </div>
                                  </div>

                                  {batchFiles.length > 0 ? (
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                                      {batchFiles.map((fileItem, fIdx) => {
                                        const cleanName = sanitizeFileName(fileItem.name);
                                        const fStatus = FILE_STATUS_LABELS[fileItem.status || b.status] || b.status;
                                        return (
                                          <div
                                            key={`${cleanName}-${fIdx}`}
                                            className="mono"
                                            style={{
                                              display: 'flex',
                                              justifyContent: 'space-between',
                                              alignItems: 'center',
                                              gap: '0.5rem',
                                              fontSize: '0.7rem',
                                              color: '#252A36',
                                              background: 'rgba(222, 220, 220, 0.55)',
                                              borderRadius: '10px',
                                              padding: '0.28rem 0.55rem',
                                            }}
                                          >
                                            <span
                                              title={cleanName}
                                              style={{
                                                overflow: 'hidden',
                                                textOverflow: 'ellipsis',
                                                whiteSpace: 'nowrap',
                                                minWidth: 0,
                                                flex: 1,
                                                color: '#080E1E',
                                                fontWeight: 600,
                                              }}
                                            >
                                              {cleanName}
                                            </span>
                                            <span style={{ flexShrink: 0, color: '#4E4B4B' }}>
                                              {getExtBadge(cleanName)} · {formatBytes(fileItem.size)} ·{' '}
                                              <strong style={{ color: fileItem.verified ? '#080E1E' : '#991B1B' }}>
                                                {fStatus}
                                              </strong>
                                            </span>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  ) : (
                                    <p className="mono" style={{ fontSize: '0.69rem', color: '#4E4B4B' }}>
                                      {b.fileCount} files · {formatBytes(b.totalBytes)}
                                    </p>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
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
