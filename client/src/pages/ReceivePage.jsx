import { useEffect, useMemo } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { XCircle } from 'lucide-react';
import { useTransfer } from '../context/TransferContext.jsx';
import RoomHeaderCard from '../components/RoomHeaderCard.jsx';
import RoomTransferWorkspace from '../components/RoomTransferWorkspace.jsx';

const ReceivePage = () => {
  const { sessionId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();

  const {
    sessionId: activeSessionId,
    roomRole,
    connectionMode,
    connectionRoute,
    safetyCode,
    peerUsername,
    peerStatus,
    stage,
    loadingSession,
    roomClosedNotice,
    error,
    joinRoomAsReceiver,
    closeAndLeaveRoom,
  } = useTransfer();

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

  useEffect(() => {
    if (roomClosedNotice) {
      navigate('/dashboard', { replace: true });
    }
  }, [roomClosedNotice, navigate]);

  const handleLeaveRoom = async () => {
    await closeAndLeaveRoom();
    navigate('/dashboard', { replace: true });
  };

  if (loadingSession) {
    return (
      <div className="card" style={{ textAlign: 'center', padding: '3rem' }}>
        <p className="mono" style={{ color: '#080E1E', fontWeight: 600 }}>
          VERIFYING TRANSFER SESSION…
        </p>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem', maxWidth: '840px', margin: '0 auto' }}>
      <RoomHeaderCard
        sessionId={sessionId}
        roomRole={roomRole || 'receiver'}
        connectionMode={connectionMode}
        connectionRoute={connectionRoute}
        safetyCode={safetyCode}
        peerUsername={peerUsername}
        peerStatus={peerStatus}
        onLeaveOrClose={handleLeaveRoom}
      />

      {error && <div className="alert-error">{error}</div>}

      {activeSessionId === sessionId && (
        <RoomTransferWorkspace targetSessionId={sessionId} />
      )}

      {stage === 'declined' && (
        <div className="card" style={{ textAlign: 'center', padding: '2rem' }}>
          <XCircle size={30} style={{ color: '#991B1B', marginBottom: '0.6rem' }} />
          <h2 className="section-title">Batch Declined</h2>
          <p className="section-subtitle" style={{ marginTop: '0.35rem' }}>
            You declined the incoming batch. The room stays open if you want to send files.
          </p>
        </div>
      )}
    </div>
  );
};

export default ReceivePage;
