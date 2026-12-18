import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Lock, Send } from 'lucide-react';
import { useTransfer } from '../context/TransferContext.jsx';
import RoomHeaderCard from '../components/RoomHeaderCard.jsx';
import AcceptPrompt from '../components/AcceptPrompt.jsx';
import TransferProgress from '../components/TransferProgress.jsx';
import FileDropzone from '../components/FileDropzone.jsx';
import QrShareModal from '../components/QrShareModal.jsx';

const RoomPage = () => {
  const { sessionId: routeSessionId } = useParams();
  const navigate = useNavigate();

  const {
    sessionId,
    roomRole,
    batchDirection,
    connectionMode,
    roomCode,
    safetyCode,
    peerUsername,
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
    error,
    logs,
    acceptIncomingTransfer,
    declineIncomingTransfer,
    pauseActiveTransfer,
    resumeActiveTransfer,
    cancelActiveTransfer,
    acknowledgeReceipt,
    sendNewBatchInRoom,
    closeAndLeaveRoom,
  } = useTransfer();

  const [batchFiles, setBatchFiles] = useState([]);

  useEffect(() => {
    if (roomClosedNotice || !sessionId || sessionId !== routeSessionId) {
      navigate('/dashboard', { replace: true });
    }
  }, [roomClosedNotice, sessionId, routeSessionId, navigate]);

  const handleCloseRoom = async () => {
    await closeAndLeaveRoom();
    navigate('/dashboard', { replace: true });
  };

  const handleAddFiles = useCallback((incoming) => {
    setBatchFiles((prev) => {
      const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}:${f.lastModified}`));
      const unique = incoming.filter((f) => !existingKeys.has(`${f.name}:${f.size}:${f.lastModified}`));
      return [...prev, ...unique];
    });
  }, []);

  const handleRemoveFile = (index) => {
    setBatchFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSendAnotherBatch = async () => {
    if (batchFiles.length === 0) return;
    await sendNewBatchInRoom(batchFiles);
    setBatchFiles([]);
  };

  const isStreamingBusy =
    Boolean(hashingState) ||
    stage === 'connecting_tunnel' ||
    stage === 'streaming' ||
    stage === 'awaiting_approval';

  const canSendBatch =
    Boolean(sessionId) &&
    (Boolean(peerUsername) || connectionState === 'connected' || transfer?.isLocked) &&
    !incomingBatchPending &&
    !isStreamingBusy;

  if (!sessionId) return null;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', maxWidth: '840px', margin: '0 auto' }}>
      <RoomHeaderCard
        sessionId={sessionId}
        roomRole={roomRole || 'sender'}
        connectionMode={connectionMode}
        connectionRoute={connectionRoute}
        roomCode={roomCode}
        safetyCode={safetyCode}
        peerUsername={peerUsername}
        peerStatus={peerStatus}
        shareUrl={shareUrl}
        onShowQr={() => setShowQrModal(true)}
        onLeaveOrClose={handleCloseRoom}
      />

      {error && <div className="alert-error">{error}</div>}

      {incomingBatchPending && transfer && (
        <AcceptPrompt
          transfer={transfer}
          hasDecryptionKey={hasDecryptionKey || Boolean(sessionId)}
          onAccept={acceptIncomingTransfer}
          onDecline={declineIncomingTransfer}
          busy={acceptBusy}
        />
      )}

      {!incomingBatchPending && stage !== 'idle' && stage !== 'ready' && (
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

      {canSendBatch && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
          <div className="section-header" style={{ marginBottom: 0 }}>
            <div>
              <h2 className="section-title">Send Another Batch in This Room</h2>
              <p className="section-subtitle">
                End-to-end encrypted transfer over your paired room — no new link needed
              </p>
            </div>
            <span className="crypto-badge">
              <Lock size={12} />
              BIDIRECTIONAL ROOM
            </span>
          </div>

          <FileDropzone
            files={batchFiles}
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

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn-primary"
              disabled={batchFiles.length === 0 || isStreamingBusy}
              onClick={handleSendAnotherBatch}
            >
              <Send size={16} />
              <span>{hashingState ? 'Preparing Payload…' : 'Send Batch in Active Room'}</span>
            </button>
          </div>
        </div>
      )}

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

export default RoomPage;
