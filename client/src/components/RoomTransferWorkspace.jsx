import { useCallback, useState } from 'react';
import { Lock, Send } from 'lucide-react';
import { useTransfer, useTransferProgress } from '../context/TransferContext.jsx';
import FileDropzone from './FileDropzone.jsx';
import TransferProgress from './TransferProgress.jsx';
import AcceptPrompt from './AcceptPrompt.jsx';

const LiveTransferProgress = (props) => {
  const progress = useTransferProgress();
  return <TransferProgress {...props} progress={progress} />;
};

/**
 * Shared inside-room workspace rendered for BOTH host (/room/:sessionId) and guest
 * (/receive/:sessionId), keeping FileDropzone permanently accessible above TransferProgress.
 */
const RoomTransferWorkspace = ({ targetSessionId }) => {
  const {
    sessionId,
    batchDirection,
    peerUsername,
    transfer,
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
    logs,
    acceptIncomingTransfer,
    declineIncomingTransfer,
    pauseActiveTransfer,
    resumeActiveTransfer,
    cancelActiveTransfer,
    acknowledgeReceipt,
    sendNewBatchInRoom,
  } = useTransfer();

  const [queuedFiles, setQueuedFiles] = useState([]);

  const handleAddFiles = useCallback((incoming) => {
    setQueuedFiles((prev) => {
      const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}:${f.lastModified}`));
      const unique = incoming.filter(
        (f) => !existingKeys.has(`${f.name}:${f.size}:${f.lastModified}`)
      );
      return [...prev, ...unique];
    });
  }, []);

  const handleRemoveFile = (index) => {
    setQueuedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const handleSendFiles = async () => {
    if (queuedFiles.length === 0) return;
    await sendNewBatchInRoom(queuedFiles);
    setQueuedFiles([]);
  };

  const isBatchBusy =
    Boolean(hashingState) ||
    stage === 'connecting_tunnel' ||
    stage === 'streaming' ||
    stage === 'awaiting_approval' ||
    status === 'PAUSED' ||
    incomingBatchPending;

  const isPeerReady =
    Boolean(peerUsername) ||
    connectionState === 'connected' ||
    Boolean(transfer?.isLocked) ||
    stage === 'ready';

  const canSendNow =
    sessionId === targetSessionId &&
    queuedFiles.length > 0 &&
    isPeerReady &&
    !isBatchBusy;

  const sendButtonLabel = hashingState
    ? 'Preparing Payload…'
    : peerUsername
      ? `Send Files to @${peerUsername}`
      : 'Send Files';

  return (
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

      {/* Always render FileDropzone directly above Direct Peer-to-Peer Stream */}
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
        <div className="section-header" style={{ marginBottom: 0 }}>
          <div>
            <h2 className="section-title">
              {peerUsername ? `Send Files to @${peerUsername}` : 'Select Files for This Room'}
            </h2>
            <p className="section-subtitle">
              End-to-end encrypted direct transfer inside this paired room — reuse for unlimited batches
            </p>
          </div>
          <span className="crypto-badge">
            <Lock size={12} />
            BIDIRECTIONAL ROOM
          </span>
        </div>

        <FileDropzone
          files={queuedFiles}
          onAddFiles={handleAddFiles}
          onRemoveFile={handleRemoveFile}
          disabled={false}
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
            disabled={!canSendNow}
            onClick={handleSendFiles}
          >
            <Send size={16} />
            <span>{sendButtonLabel}</span>
          </button>
        </div>
      </div>

      {/* Keep Direct Peer-to-Peer Stream visibly rendered right below the dropzone */}
      {sessionId === targetSessionId && stage !== 'idle' && (
        <LiveTransferProgress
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
  );
};

export default RoomTransferWorkspace;
