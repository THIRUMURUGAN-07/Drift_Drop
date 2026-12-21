import {
  AlertTriangle,
  CheckCircle2,
  Lock,
  Pause,
  Play,
  ShieldCheck,
  Terminal,
  XCircle,
} from 'lucide-react';
import { formatBytes, formatDuration, sanitizeFileName } from '../utils/fileChunker.js';

const STAGES = [
  { key: 'waiting_peer', label: '1. Waiting for Peer' },
  { key: 'awaiting_approval', label: '2. Awaiting Approval' },
  { key: 'connecting_tunnel', label: '3. Establishing Tunnel' },
  { key: 'streaming', label: '4. Streaming Data' },
  { key: 'completed', label: '5. Completed & Verified' },
];

const getStageIndex = (stageKey) => STAGES.findIndex((s) => s.key === stageKey);

const TransferProgress = ({
  direction,
  stage,
  progress,
  connectionState,
  connectionRoute,
  status,
  pausedBy,
  verificationResults,
  acknowledged,
  onAcknowledge,
  ackBusy,
  onPause,
  onResume,
  onCancel,
  onRetryConnection,
  relayConfigured,
  watchdogAlert,
  logs = [],
}) => {
  const bytesTransferred = progress?.bytesTransferred || 0;
  const totalBytes = progress?.totalBytes || 0;
  const allFilesVerified =
    Array.isArray(verificationResults) &&
    verificationResults.length > 0 &&
    verificationResults.every((r) => r.verified);

  const isRoomReadyIdle = status === 'READY' || stage === 'ready';

  let percentNumber = 0;
  if (
    status === 'COMPLETED' ||
    stage === 'completed' ||
    (allFilesVerified && direction === 'incoming')
  ) {
    percentNumber = 100;
  } else if (totalBytes > 0) {
    percentNumber = Math.min(99.9, (bytesTransferred / totalBytes) * 100);
  }
  const percentDisplay =
    percentNumber >= 100 ? '100%' : `${percentNumber.toFixed(1)}%`;

  const isCompleted = status === 'COMPLETED';
  const isPaused = status === 'PAUSED';
  const isDisconnected =
    !isCompleted &&
    !isRoomReadyIdle &&
    (connectionState === 'failed' || connectionState === 'disconnected');
  const isErrorLike =
    status === 'FAILED' || status === 'REJECTED' || status === 'CANCELLED' || isDisconnected;

  const displayStatus = isDisconnected
    ? isPaused
      ? 'PAUSED (DISCONNECTED)'
      : 'CONNECTION LOST'
    : status;

  const canPause = Boolean(onPause) && stage === 'streaming' && status === 'IN_PROGRESS';
  const canResume = Boolean(onResume) && status === 'PAUSED';

  const canCancel =
    Boolean(onCancel) &&
    !isRoomReadyIdle &&
    (status === 'PENDING_ACCEPT' ||
      status === 'PAUSED' ||
      stage === 'waiting_peer' ||
      stage === 'awaiting_approval' ||
      stage === 'connecting_tunnel' ||
      stage === 'streaming');

  const activeStageIndex = isRoomReadyIdle ? -1 : getStageIndex(stage);

  const tunnelPillLabel =
    connectionState === 'connected'
      ? 'TUNNEL: CONNECTED'
      : connectionState
        ? `TUNNEL: ${connectionState.toUpperCase()}`
        : isRoomReadyIdle
          ? 'TUNNEL: CONNECTING'
          : '';

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      <div className="section-header" style={{ marginBottom: 0, flexWrap: 'wrap' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
            <span className="crypto-badge">
              <Lock size={12} />
              End-to-End Encrypted
            </span>
            <span
              className={`status-pill ${
                isCompleted || isRoomReadyIdle ? 'active' : isErrorLike ? 'failed' : 'active'
              }`}
            >
              {displayStatus}
            </span>
            {tunnelPillLabel && (
              <span className="status-pill mono">{tunnelPillLabel}</span>
            )}
            {connectionRoute && (
              <span className="status-pill">{connectionRoute}</span>
            )}
          </div>
          <h3 className="section-title" style={{ marginTop: '0.6rem' }}>
            {progress?.currentFileName
              ? `${direction === 'outgoing' ? 'Sending' : 'Receiving'}: ${sanitizeFileName(progress.currentFileName)}`
              : 'Direct Peer-to-Peer Stream'}
          </h3>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
          {canPause && (
            <button type="button" className="btn-secondary" onClick={onPause}>
              <Pause size={15} />
              <span>Pause</span>
            </button>
          )}
          {canResume && (
            <button type="button" className="btn-primary" onClick={onResume}>
              <Play size={15} />
              <span>Resume</span>
            </button>
          )}
          {canCancel && (
            <button type="button" className="btn-danger" onClick={onCancel}>
              <XCircle size={15} />
              <span>Cancel Transfer</span>
            </button>
          )}
          <div className="mono" style={{ fontSize: '1.35rem', fontWeight: 700, color: '#080E1E', marginLeft: '0.25rem' }}>
            {percentDisplay}
          </div>
        </div>
      </div>

      {isRoomReadyIdle && (
        <div className="alert-info">
          Room connected — drop, browse, or paste files above to start transferring.
        </div>
      )}

      {isPaused && (
        <div className="alert-info" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem', flexWrap: 'wrap' }}>
          <span>
            {pausedBy?.isSelf
              ? 'Paused by you — stream and saved progress remain intact.'
              : `Paused by @${pausedBy?.username || 'peer'} — waiting to resume.`}
          </span>
          {onResume && (
            <button
              type="button"
              className="btn-primary"
              onClick={onResume}
              style={{ padding: '0.35rem 0.85rem', fontSize: '0.78rem' }}
            >
              <Play size={13} />
              <span>Resume</span>
            </button>
          )}
        </div>
      )}

      {/* 5-Stage Progress Stepper */}
      <div className="stepper-grid" aria-label="Transfer stages">
        {STAGES.map((step, idx) => {
          const isCurrent = idx === activeStageIndex;
          const isDone = activeStageIndex > idx || (step.key === 'completed' && isCompleted);
          return (
            <div
              key={step.key}
              className={`step-chip ${isCurrent ? 'current' : isDone ? 'done' : ''}`}
            >
              <span>{step.label}</span>
            </div>
          );
        })}
      </div>

      <div
        className="progress-track"
        role="progressbar"
        aria-valuenow={Math.round(percentNumber)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="progress-fill" style={{ width: `${percentNumber}%` }} />
      </div>

      {watchdogAlert && (
        <div
          className="alert-error"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '0.75rem',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', minWidth: 0, flex: 1 }}>
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <span>{watchdogAlert}</span>
          </div>
          {onRetryConnection && (
            <button
              type="button"
              className="btn-secondary"
              onClick={onRetryConnection}
              style={{ padding: '0.35rem 0.85rem', fontSize: '0.76rem', flexShrink: 0 }}
            >
              Retry Connection
            </button>
          )}
        </div>
      )}

      <div className="metrics-grid">
        <div className="metric-box">
          <div className="metric-label">Transfer Speed</div>
          <div className="metric-value">
            {isPaused ? 'PAUSED' : `${(progress?.speedMBps || 0).toFixed(2)} MB/s`}
          </div>
        </div>

        <div className="metric-box">
          <div className="metric-label">DATA PACKETS</div>
          <div className="metric-value">
            {progress?.chunksTransferred || 0} / {progress?.totalChunks || 0}
          </div>
        </div>

        <div className="metric-box">
          <div className="metric-label">Volume</div>
          <div
            className="metric-value"
            style={{
              whiteSpace: 'nowrap',
              fontSize: 'clamp(0.72rem, 1.9vw, 0.9rem)',
            }}
          >
            {formatBytes(bytesTransferred)} / {formatBytes(totalBytes)}
          </div>
        </div>

        <div className="metric-box">
          <div className="metric-label">Elapsed / ETA</div>
          <div
            className="metric-value"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '0.1rem',
              whiteSpace: 'nowrap',
            }}
          >
            <span>{formatDuration(progress?.elapsedSeconds)}</span>
            <span style={{ fontSize: '0.74rem', color: '#4E4B4B', fontWeight: 600 }}>
              ETA {isPaused || isDisconnected ? '--:--' : formatDuration(progress?.etaSeconds)}
            </span>
          </div>
        </div>
      </div>

      {relayConfigured === false && !connectionRoute && isRoomReadyIdle && (
        <p className="mono" style={{ fontSize: '0.7rem', color: '#4E4B4B' }}>
          TIP: For best results across separate mobile networks, keep both devices on the same Wi-Fi or configure a relay server in deployment settings.
        </p>
      )}

      {progress?.storageMode && direction === 'incoming' && (
        <p className="mono" style={{ fontSize: '0.75rem', color: '#4E4B4B' }}>
          STORAGE MODE:{' '}
          {progress.storageMode === 'disk-stream'
            ? 'Direct Device Storage'
            : 'Direct Browser Download'}
        </p>
      )}

      {verificationResults && verificationResults.length > 0 && (
        <div className="card-elevated" style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.86rem', fontWeight: 600, color: '#080E1E' }}>
            <ShieldCheck size={16} style={{ color: '#080E1E' }} />
            <span>Verified Integrity Check</span>
          </div>

          {verificationResults.map((res, idx) => (
            <div
              key={`${res.fileName}-${idx}`}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                fontSize: '0.8rem',
                paddingTop: '0.45rem',
                borderTop: '1px solid rgba(15, 23, 42, 0.08)',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <p style={{ color: '#080E1E', fontWeight: 600 }}>{sanitizeFileName(res.fileName)}</p>
                <p className="mono" style={{ fontSize: '0.72rem', color: '#4E4B4B' }}>
                  Integrity ID: {res.actualHash.slice(0, 24)}…
                </p>
              </div>
              <span
                className={`status-pill ${res.verified ? 'completed' : 'failed'}`}
                style={{ flexShrink: 0 }}
              >
                {res.verified ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                {res.verified ? 'VERIFIED' : 'MISMATCH'}
              </span>
            </div>
          ))}
        </div>
      )}

      {direction === 'incoming' && verificationResults && verificationResults.length > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
          <span className="mono" style={{ fontSize: '0.8rem', color: acknowledged ? '#080E1E' : '#252A36', fontWeight: 600 }}>
            {acknowledged
              ? 'RECEIPT ACKNOWLEDGED & LOGGED'
              : 'Confirm verified integrity and acknowledge receipt to complete audit log'}
          </span>

          {!acknowledged && onAcknowledge && (
            <button
              type="button"
              className="btn-primary"
              onClick={onAcknowledge}
              disabled={ackBusy}
            >
              <CheckCircle2 size={16} />
              <span>{ackBusy ? 'Logging…' : 'Acknowledge Receipt'}</span>
            </button>
          )}
        </div>
      )}

      {direction === 'outgoing' && !acknowledged && stage === 'completed' && (
        <div className="alert-info" style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
          <ShieldCheck size={16} />
          <span>All packets sent. Awaiting peer receipt acknowledgment…</span>
        </div>
      )}

      {direction === 'outgoing' && acknowledged && (
        <div className="alert-info" style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
          <CheckCircle2 size={16} />
          <span>Receiver verified file integrity and acknowledged receipt.</span>
        </div>
      )}

      {logs.length > 0 && (
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', marginBottom: '0.45rem', fontSize: '0.75rem', color: '#4E4B4B' }}>
            <Terminal size={13} />
            <span className="mono">LIVE SESSION LOG</span>
          </div>
          <div className="session-log-box">
            {logs.map((entry) => (
              <div
                key={entry.id}
                style={{
                  color:
                    entry.tone === 'error'
                      ? '#F87171'
                      : entry.tone === 'accent'
                        ? '#F2F0F0'
                        : '#DEDCDC',
                }}
              >
                <span style={{ color: '#9A9898' }}>[{entry.time}]</span> {entry.text}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};

export default TransferProgress;
