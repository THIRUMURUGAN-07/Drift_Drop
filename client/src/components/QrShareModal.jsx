import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Check, Copy, KeyRound, Lock, Radio, X } from 'lucide-react';

const QrShareModal = ({ shareUrl, roomCode, sessionId, peerStatus, onClose }) => {
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        onClose?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  if (!shareUrl && !roomCode) return null;

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      setCopiedUrl(false);
    }
  };

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(roomCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      setCopiedCode(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Encrypted Share Session"
      onClick={onClose}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="section-header" style={{ marginBottom: '0.75rem' }}>
          <div>
            <h3 className="section-title">Share Encrypted P2P Session</h3>
            <p className="section-subtitle">
              Scan QR, copy the protected link, or enter the short Room Code
            </p>
          </div>
          <button
            type="button"
            className="btn-secondary"
            onClick={onClose}
            aria-label="Close modal"
            style={{ padding: '0.4rem' }}
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <span className="crypto-badge">
            <Lock size={13} />
            PRIVATE ROOM KEY IN #HASH
          </span>
          <span className="status-pill active">
            <Radio size={12} />
            {peerStatus}
          </span>
        </div>

        {roomCode && (
          <div
            className="card-elevated"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.75rem',
              marginTop: '0.85rem',
              flexWrap: 'wrap',
            }}
          >
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.72rem', color: '#4E4B4B', fontWeight: 600 }} className="mono">
                <KeyRound size={12} />
                <span>SHORT ROOM CODE (EXPIRES 20 MIN)</span>
              </div>
              <div
                className="mono"
                style={{
                  fontSize: '1.35rem',
                  fontWeight: 700,
                  letterSpacing: '0.14em',
                  color: '#080E1E',
                  marginTop: '0.2rem',
                }}
              >
                {roomCode}
              </div>
            </div>

            <button
              type="button"
              className="btn-primary"
              onClick={handleCopyCode}
              style={{ padding: '0.5rem 0.9rem', fontSize: '0.8rem' }}
            >
              {copiedCode ? <Check size={15} /> : <Copy size={15} />}
              <span>{copiedCode ? 'Copied' : 'Copy Code'}</span>
            </button>
          </div>
        )}

        {shareUrl && (
          <>
            <div style={{ display: 'flex', justifyContent: 'center', marginTop: '0.85rem' }}>
              <div className="qr-frame">
                <QRCodeSVG value={shareUrl} size={190} level="M" bgColor="#f2f0f0" fgColor="#080e1e" />
              </div>
            </div>

            <div className="field-group" style={{ marginTop: '0.5rem' }}>
              <label className="field-label" htmlFor="share-link-input">
                Encrypted Share URL (Session {sessionId?.slice(0, 8)}…)
              </label>
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <input
                  id="share-link-input"
                  type="text"
                  readOnly
                  value={shareUrl}
                  className="input input-mono"
                  onClick={(e) => e.target.select()}
                />
                <button
                  type="button"
                  className="btn-primary"
                  onClick={handleCopyUrl}
                  style={{ flexShrink: 0, padding: '0.62rem 1rem' }}
                >
                  {copiedUrl ? <Check size={16} /> : <Copy size={16} />}
                  <span>{copiedUrl ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            </div>
          </>
        )}

        <p style={{ fontSize: '0.76rem', color: '#4E4B4B', marginTop: '0.9rem' }}>
          Keep this workspace open until your peer connects. Room locks permanently to the first
          authenticated peer.
        </p>
      </div>
    </div>
  );
};

export default QrShareModal;
