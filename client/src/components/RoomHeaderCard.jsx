import { Link } from 'react-router-dom';
import { ArrowLeft, LogOut, QrCode } from 'lucide-react';

const RoomHeaderCard = ({
  sessionId,
  roomRole,
  peerUsername,
  peerStatus,
  shareUrl,
  onShowQr,
  onLeaveOrClose,
}) => {
  const isHost = roomRole === 'sender';

  return (
    <div
      className="card"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '1rem',
        flexWrap: 'wrap',
        padding: '1.15rem 1.35rem',
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
          <span className="crypto-badge">
            <span className="user-dot" />
            Inside Room · {sessionId?.slice(0, 8)}…
          </span>
          <span className="status-pill active">
            {isHost ? 'HOST / SENDER' : 'CONNECTED PEER'}
          </span>
        </div>

        <p style={{ fontSize: '0.92rem', color: '#FFFFFF', fontWeight: 500 }}>
          {peerUsername ? (
            <>
              Connected with <strong>@{peerUsername}</strong>
            </>
          ) : (
            <span style={{ color: '#A3A3A3' }}>{peerStatus || 'Waiting for peer to join…'}</span>
          )}
        </p>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
        <Link to="/dashboard" className="btn-secondary" style={{ textDecoration: 'none' }}>
          <ArrowLeft size={15} />
          <span>Back to Workspace</span>
        </Link>

        {shareUrl && onShowQr && (
          <button type="button" className="btn-secondary" onClick={onShowQr}>
            <QrCode size={15} />
            <span>Show QR &amp; Share Link</span>
          </button>
        )}

        <button type="button" className="btn-danger" onClick={onLeaveOrClose}>
          <LogOut size={15} />
          <span>{isHost ? 'Close Room' : 'Leave Room'}</span>
        </button>
      </div>
    </div>
  );
};

export default RoomHeaderCard;
