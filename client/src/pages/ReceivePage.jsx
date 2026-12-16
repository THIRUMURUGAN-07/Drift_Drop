import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Lock, LogOut, Send, XCircle } from 'lucide-react';
import { useTransfer } from '../context/TransferContext.jsx';
import AcceptPrompt from '../components/AcceptPrompt.jsx';
import TransferProgress from '../components/TransferProgress.jsx';
import FileDropzone from '../components/FileDropzone.jsx';

const ReceivePage = () => {
  const { sessionId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();

  const {
    sessionId: activeSessionId,
    batchDirection,
    transfer,
    stage,
    status,
    connectionState,
    hashingState,
    progress,
    verificationResults,
    acknowledged,
    ackBusy,
    acceptBusy,
    loadingSession,
    incomingBatchPending,
    hasDecryptionKey,
    watchdogAlert,
    roomClosedNotice,
    error,
    logs,
    joinRoomAsReceiver,
    acceptIncomingTransfer,
    declineIncomingTransfer,
    cancelActiveTransfer,
    acknowledgeReceipt,
    sendNewBatchInRoom,
    closeAndLeaveRoom,
  } = useTransfer();

  const [replyFiles, setReplyFiles] = useState([]);

  const { keyFromHash, tokenFromHash } = useMemo(() => {
    const hash = location.hash || window.location.hash || '';
    const params = new URLSearchParams(hash.replace(/^#/, ''));
    return {
      keyFromHash: params.get('key'),
      tokenFromHash: params.get('token'),
    };
  }, [location.hash]);

  useEffect(() => {
    if (sessionId) {
      joinRoomAsReceiver(sessionId, keyFromHash, tokenFromHash);
    }
  }, [sessionId, keyFromHash, tokenFromHash, joinRoomAsReceiver]);

  // Redirect receiver back to /dashboard automatically if the peer closes/ends the room
  useEffect(() => {
    if (roomClosedNotice) {
      navigate('/dashboard', { replace: true });
    }
  }, [roomClosedNotice, navigate]);

  const handleLeaveRoom = async () => {
    await closeAndLeaveRoom();
    navigate('/dashboard', { replace: true });
  };

  const handleAddReplyFiles = useCallback((incoming) => {
    setReplyFiles((prev) => {
      const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}:${f.lastModified}`));
      const unique = incoming.filter((f) => !existingKeys.has(`${f.name}:${f.size}:${f.lastModified}`));
      return [...prev, ...unique];
    });
  }, []);

  const handleRemoveReplyFile = (index) => {
    setReplyFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSendBackInRoom = async () => {
    if (replyFiles.length === 0) return;
    await sendNewBatchInRoom(replyFiles);
    setReplyFiles([]);
  };

  const isStreamingBusy =
    Boolean(hashingState) || stage === 'connecting_tunnel' || stage === 'streaming';

  const canSendBack =
    activeSessionId === sessionId &&
    (connectionState === 'connected' || transfer?.isLocked) &&
    !incomingBatchPending &&
    !isStreamingBusy &&
    stage !== 'declined';

  if (loadingSession) {
    return (
      <div className="card" style={{ textAlign: 'center', padding: '3rem' }}>
        <p className="mono" style={{ color: '#FFFFFF' }}>
          VERIFYING TRANSFER SESSION…
        </p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', maxWidth: '800px', margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
        {/* Back to Workspace navigates without cancelling or disconnecting the active transfer */}
        <Link to="/dashboard" className="btn-secondary" style={{ textDecoration: 'none' }}>
          <ArrowLeft size={15} />
          <span>Back to Workspace</span>
        </Link>

        {/* Leave Room terminates the session cleanly and redirects to /dashboard */}
        <button type="button" className="btn-danger" onClick={handleLeaveRoom}>
          <LogOut size={15} />
          <span>Leave Room</span>
        </button>
      </div>

      {error && <div className="alert-error">{error}</div>}

      {incomingBatchPending && transfer && (
        <AcceptPrompt
          transfer={transfer}
          hasDecryptionKey={hasDecryptionKey || Boolean(activeSessionId)}
          onAccept={acceptIncomingTransfer}
          onDecline={declineIncomingTransfer}
          busy={acceptBusy}
        />
      )}

      {!incomingBatchPending &&
        activeSessionId === sessionId &&
        stage !== 'declined' &&
        stage !== 'idle' && (
          <TransferProgress
            direction={batchDirection || 'incoming'}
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

      {/* Bidirectional same-room sender panel for receiver */}
      {canSendBack && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
          <div className="section-header" style={{ marginBottom: 0 }}>
            <div>
              <h2 className="section-title">Send Files Back in This Room</h2>
              <p className="section-subtitle">
                Bidirectional encrypted transfer over your paired room — no new link needed
              </p>
            </div>
            <span className="crypto-badge">
              <Lock size={12} />
              BIDIRECTIONAL ROOM
            </span>
          </div>

          <FileDropzone
            files={replyFiles}
            onAddFiles={handleAddReplyFiles}
            onRemoveFile={handleRemoveReplyFile}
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
              disabled={replyFiles.length === 0 || isStreamingBusy}
              onClick={handleSendBackInRoom}
            >
              <Send size={16} />
              <span>{hashingState ? 'Preparing Payload…' : 'Send Files in Room'}</span>
            </button>
          </div>
        </div>
      )}

      {stage === 'declined' && (
        <div className="card" style={{ textAlign: 'center', padding: '2.5rem' }}>
          <XCircle size={32} style={{ color: '#EF4444', marginBottom: '0.75rem' }} />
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
