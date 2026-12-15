import { CheckCircle2, Lock, ShieldCheck, XCircle } from 'lucide-react';
import { formatBytes } from '../utils/fileChunker.js';

const TransferProgress = ({
  role,
  progress,
  connectionState,
  status,
  verificationResults,
  acknowledged,
  onAcknowledge,
  ackBusy,
}) => {
  const bytesTransferred = progress?.bytesTransferred || 0;
  const totalBytes = progress?.totalBytes || 0;
  const percent =
    totalBytes > 0 ? Math.min(100, Math.round((bytesTransferred / totalBytes) * 100)) : 0;

  const isCompleted = status === 'COMPLETED';
  const isFailed = status === 'FAILED' || status === 'REJECTED';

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
                isCompleted ? 'completed' : isFailed ? 'failed' : ''
              }`}
            >
              {status}
            </span>
            {connectionState && (
              <span className="status-pill mono">ICE: {connectionState.toUpperCase()}</span>
            )}
          </div>
          <h3 className="section-title" style={{ marginTop: '0.6rem' }}>
            {progress?.currentFileName
              ? `${role === 'sender' ? 'Sending' : 'Receiving'}: ${progress.currentFileName}`
              : 'Direct Peer-to-Peer Stream'}
          </h3>
        </div>

        <div className="mono" style={{ fontSize: '1.35rem', fontWeight: 700, color: '#34D399' }}>
          {percent}%
        </div>
      </div>

      <div className="progress-track" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div className="progress-fill" style={{ width: `${percent}%` }} />
      </div>

      <div className="metrics-grid">
        <div className="metric-box">
          <div className="metric-label">Transfer Speed</div>
          <div className="metric-value">
            {(progress?.speedMBps || 0).toFixed(2)} MB/s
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
          <div className="metric-value">
            {formatBytes(bytesTransferred)} / {formatBytes(totalBytes)}
          </div>
        </div>
      </div>

      {progress?.storageMode && role === 'receiver' && (
        <p className="mono" style={{ fontSize: '0.76rem', color: '#6B8E7B' }}>
          WRITE PIPELINE: {progress.storageMode === 'disk-stream' ? 'File System Access API (Direct Disk)' : 'Blob Stream Fallback'}
        </p>
      )}

      {verificationResults && verificationResults.length > 0 && (
        <div className="card-elevated" style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontSize: '0.86rem', fontWeight: 600, color: '#ECFDF5' }}>
            <ShieldCheck size={16} style={{ color: '#34D399' }} />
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
                paddingTop: '0.35rem',
                borderTop: '1px solid #1A2E23',
              }}
            >
              <div style={{ minWidth: 0 }}>
                <p style={{ color: '#ECFDF5', fontWeight: 500 }}>{res.fileName}</p>
                <p className="mono" style={{ fontSize: '0.72rem', color: '#6B8E7B' }}>
                  {res.actualHash.slice(0, 24)}…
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

      {role === 'receiver' && verificationResults && verificationResults.length > 0 && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
          <span className="mono" style={{ fontSize: '0.8rem', color: acknowledged ? '#86EFAC' : '#6B8E7B' }}>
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

      {role === 'sender' && acknowledged && (
        <div className="alert-info" style={{ display: 'flex', alignItems: 'center', gap: '0.55rem' }}>
          <CheckCircle2 size={16} />
          <span>Receiver verified file integrity and acknowledged receipt.</span>
        </div>
      )}
    </div>
  );
};

export default TransferProgress;
