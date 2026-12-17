import { Suspense, lazy, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Check, Radio, X } from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import { TransferProvider, useTransfer } from './context/TransferContext.jsx';
import Navbar from './components/Navbar.jsx';

const AuthPage = lazy(() => import('./pages/AuthPage.jsx'));
const DashboardPage = lazy(() => import('./pages/DashboardPage.jsx'));
const ReceivePage = lazy(() => import('./pages/ReceivePage.jsx'));
const RoomPage = lazy(() => import('./pages/RoomPage.jsx'));

const PageFallback = () => (
  <div className="main-container" style={{ textAlign: 'center', paddingTop: '4rem' }}>
    <p className="mono" style={{ color: '#FFFFFF' }}>
      LOADING WORKSPACE…
    </p>
  </div>
);

const ProtectedRoute = ({ children }) => {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="main-container" style={{ textAlign: 'center', paddingTop: '4rem' }}>
        <p className="mono" style={{ color: '#FFFFFF' }}>
          INITIALIZING ENCRYPTED SESSION…
        </p>
      </div>
    );
  }

  if (!user) {
    const fullTarget = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/auth" replace state={{ from: fullTarget }} />;
  }

  return children;
};

const PublicOnlyRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (user) return <Navigate to="/dashboard" replace />;
  return children;
};

const IncomingFriendInviteBanner = () => {
  const navigate = useNavigate();
  const { incomingInvite, respondToFriendInvite } = useTransfer();
  const [busy, setBusy] = useState(false);

  if (!incomingInvite) return null;

  const handleAction = async (action) => {
    setBusy(true);
    try {
      const targetSessionId = await respondToFriendInvite(incomingInvite.sessionId, action);
      if (action === 'ACCEPT' && targetSessionId) {
        navigate(`/receive/${targetSessionId}`);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="active-session-banner"
      style={{ marginBottom: '1.25rem', borderColor: '#FFFFFF' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', flexWrap: 'wrap' }}>
        <span className="crypto-badge">
          <Radio size={13} />
          DIRECT FRIEND INVITE
        </span>
        <span style={{ fontSize: '0.9rem', color: '#FFFFFF' }}>
          <strong>@{incomingInvite.from?.username}</strong> wants to connect directly in a private room
        </span>
      </div>

      <div style={{ display: 'flex', gap: '0.55rem' }}>
        <button
          type="button"
          className="btn-primary"
          disabled={busy}
          onClick={() => handleAction('ACCEPT')}
          style={{ padding: '0.45rem 0.9rem', fontSize: '0.8rem' }}
        >
          <Check size={14} />
          <span>{busy ? 'Connecting…' : 'Accept'}</span>
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={busy}
          onClick={() => handleAction('DECLINE')}
          style={{ padding: '0.45rem 0.85rem', fontSize: '0.8rem' }}
        >
          <X size={14} />
          <span>Decline</span>
        </button>
      </div>
    </div>
  );
};

const App = () => {
  return (
    <AuthProvider>
      <BrowserRouter>
        <TransferProvider>
          <div className="app-shell">
            <Navbar />
            <main className="main-container">
              <IncomingFriendInviteBanner />
              <Suspense fallback={<PageFallback />}>
                <Routes>
                  <Route
                    path="/auth"
                    element={
                      <PublicOnlyRoute>
                        <AuthPage />
                      </PublicOnlyRoute>
                    }
                  />
                  <Route
                    path="/"
                    element={
                      <ProtectedRoute>
                        <DashboardPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/dashboard"
                    element={
                      <ProtectedRoute>
                        <DashboardPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/room/:sessionId"
                    element={
                      <ProtectedRoute>
                        <RoomPage />
                      </ProtectedRoute>
                    }
                  />
                  <Route
                    path="/receive/:sessionId"
                    element={
                      <ProtectedRoute>
                        <ReceivePage />
                      </ProtectedRoute>
                    }
                  />
                  <Route path="*" element={<Navigate to="/dashboard" replace />} />
                </Routes>
              </Suspense>
            </main>
          </div>
        </TransferProvider>
      </BrowserRouter>
    </AuthProvider>
  );
};

export default App;
