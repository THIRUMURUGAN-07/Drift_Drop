import { useEffect } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTransfer } from '../context/TransferContext.jsx';
import RoomHeaderCard from '../components/RoomHeaderCard.jsx';
import RoomTransferWorkspace from '../components/RoomTransferWorkspace.jsx';
import QrShareModal from '../components/QrShareModal.jsx';

const RoomPage = () => {
  const { sessionId: routeSessionId } = useParams();
  const navigate = useNavigate();

  const {
    sessionId,
    roomRole,
    connectionMode,
    connectionRoute,
    roomCode,
    safetyCode,
    peerUsername,
    shareUrl,
    showQrModal,
    setShowQrModal,
    peerStatus,
    roomClosedNotice,
    error,
    closeAndLeaveRoom,
  } = useTransfer();

  useEffect(() => {
    if (roomClosedNotice || !sessionId || sessionId !== routeSessionId) {
      navigate('/dashboard', { replace: true });
    }
  }, [roomClosedNotice, sessionId, routeSessionId, navigate]);

  const handleCloseRoom = async () => {
    await closeAndLeaveRoom();
    navigate('/dashboard', { replace: true });
  };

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

      <RoomTransferWorkspace targetSessionId={sessionId} />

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
