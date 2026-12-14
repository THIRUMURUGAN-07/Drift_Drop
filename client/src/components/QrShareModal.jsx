import { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Check, Copy, Lock, Radio, X } from 'lucide-react';

const QrShareModal = ({ shareUrl, sessionId, peerStatus, onClose }) => {
  const [copied, setCopied] = useState(false);

  if (!shareUrl) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Encrypted Share Link">
      <div className="modal-card">
        <div className="section-header" style={{ marginBottom: '0.75rem' }}>
          <div>
            <h3 className="section-title">Share Encrypted P2P Session</h3>
            <p className="section-subtitle">
              Scan on local Wi-Fi or send the link for long-range NAT/TURN transfer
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
            AES-256-GCM KEY IN URL #HASH
          </span>
          <span className="status-pill">
            <Radio size={12} />
            {peerStatus}
          </span>
        </div>

        <div style={{ display: 'flex', justifyContent: 'center' }}>
          <div className="qr-frame">
            <QRCodeSVG value={shareUrl} size={200} level="M" bgColor="#ffffff" fgColor="#03120A" />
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
              onClick={handleCopy}
              style={{ flexShrink: 0, padding: '0.65rem 1rem' }}
            >
              {copied ? <Check size={16} /> : <Copy size={16} />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
          </div>
        </div>

        <p style={{ fontSize: '0.76rem', color: '#6B8E7B', marginTop: '0.9rem' }}>
          Keep this tab open until the receiver accepts and completes the encrypted stream. The
          decryption key never leaves your browser or touches the signaling server.
        </p>
      </div>
    </div>
  );
};

export default QrShareModal;
