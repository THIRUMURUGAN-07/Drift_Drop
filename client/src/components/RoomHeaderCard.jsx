import { Link } from 'react-router-dom';
import { ArrowLeft, KeyRound, LogOut, QrCode, ShieldCheck } from 'lucide-react';

const MODE_LABEL = {
  QR_LINK: 'QR / LINK',
  ROOM_CODE: 'ROOM CODE',
  FRIEND_DIRECT: 'DIRECT FRIEND',
};

const RoomHeaderCard = ({
  sessionId,
  roomRole,
  connectionMode,
  connectionRoute,
  roomCode,
  safetyCode,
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
          <span className="crypto-badge">
            <span className="user-dot" />
            Inside Room · {sessionId?.slice(0, 8)}…
          </span>
          <span className="status-pill active">
            {isHost ? 'HOST' : 'CONNECTED PEER'}
          </span>
          {connectionMode && (
            <span className="status-pill">{MODE_LABEL[connectionMode] || connectionMode}</span>
          )}
          {connectionRoute && (
            <span className="status-pill active">{connectionRoute}</span>
          )}
          {safetyCode && (
            <span
              className="status-pill completed"
              title="Verify this 4-digit safety code matches your peer's screen"
            >
              <ShieldCheck size={12} />
              SAFETY CODE: {safetyCode}
            </span>
          )}
          {roomCode && !peerUsername && (
            <span className="status-pill active">
              <KeyRound size={12} />
              CODE: {roomCode}
            </span>
          )}
        </div>

        <p style={{ fontSize: '0.92rem', color: '#080E1E', fontWeight: 600 }}>
          {peerUsername ? (
            <>
              Connected with <strong>@{peerUsername}</strong>
            </>
          ) : (
            <span style={{ color: '#64748B', fontWeight: 500 }}>{peerStatus || 'Waiting for peer to join…'}</span>
          )}
        </p>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', flexWrap: 'wrap' }}>
        <Link to="/dashboard" className="btn-secondary" style={{ textDecoration: 'none' }}>
          <ArrowLeft size={15} />
          <span>Back to Workspace</span>
        </Link>

        {(shareUrl || roomCode) && onShowQr && (
          <button type="button" className="btn-secondary" onClick={onShowQr}>
            <QrCode size={15} />
            <span>Show QR &amp; Code</span>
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
