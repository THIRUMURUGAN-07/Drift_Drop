import { CheckCircle2, FileText, HardDriveDownload, Lock, XCircle } from 'lucide-react';
import { formatBytes } from '../utils/fileChunker.js';

const AcceptPrompt = ({ transfer, hasDecryptionKey, onAccept, onDecline, busy }) => {
  if (!transfer) return null;

  const supportsFilePicker =
    typeof window !== 'undefined' &&
    (typeof window.showSaveFilePicker === 'function' ||
      typeof window.showDirectoryPicker === 'function');

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.15rem' }}>
      <div className="section-header" style={{ marginBottom: 0 }}>
        <div>
          <span className="crypto-badge" style={{ marginBottom: '0.55rem' }}>
            <Lock size={13} />
            END-TO-END AES-256-GCM
          </span>
          <h2 className="section-title">Incoming Encrypted Transfer</h2>
          <p className="section-subtitle">
            From <strong style={{ color: '#86EFAC' }}>@{transfer.sender?.username || 'peer'}</strong> (
            {transfer.sender?.email || 'verified user'})
          </p>
        </div>

        <div style={{ textAlign: 'right' }}>
          <p className="mono" style={{ fontSize: '1.1rem', fontWeight: 600, color: '#86EFAC' }}>
            {formatBytes(transfer.totalSize)}
          </p>
          <p className="mono" style={{ fontSize: '0.74rem', color: '#6B8E7B' }}>
            {transfer.files?.length || 0} {(transfer.files?.length || 0) === 1 ? 'FILE' : 'FILES'}
          </p>
        </div>
      </div>

      {!hasDecryptionKey && (
        <div className="alert-error">
          Decryption key is missing from the URL <code>#key=</code> fragment. Ask the sender for the
          full QR code or share link.
        </div>
      )}

      <div className="file-list" style={{ marginTop: 0 }}>
        {transfer.files?.map((file, idx) => (
          <div key={`${file.fileName}-${idx}`} className="file-row">
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', minWidth: 0 }}>
              <FileText size={16} style={{ color: '#34D399', flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <p
                  style={{
                    fontSize: '0.88rem',
                    fontWeight: 500,
                    color: '#ECFDF5',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {file.fileName}
                </p>
                <p className="mono" style={{ fontSize: '0.73rem', color: '#6B8E7B' }}>
                  {formatBytes(file.fileSize)} · SHA-256: {file.sha256Hash?.slice(0, 14)}…
                </p>
              </div>
            </div>
          </div>
        ))}
      </div>

      <div className="alert-info" style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
        <HardDriveDownload size={16} style={{ flexShrink: 0 }} />
        <span>
          {supportsFilePicker
            ? 'Direct-to-disk streaming enabled: clicking Accept will ask where to save directly on disk without filling RAM.'
            : 'Browser blob-stream fallback active: decrypted chunks will save automatically once complete.'}
        </span>
      </div>

      <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn-danger"
          onClick={onDecline}
          disabled={busy}
        >
          <XCircle size={16} />
          <span>Decline</span>
        </button>

        <button
          type="button"
          className="btn-primary"
          onClick={onAccept}
          disabled={busy || !hasDecryptionKey}
        >
          <CheckCircle2 size={16} />
          <span>{busy ? 'Connecting…' : 'Accept Transfer'}</span>
        </button>
      </div>
    </div>
  );
};

export default AcceptPrompt;
