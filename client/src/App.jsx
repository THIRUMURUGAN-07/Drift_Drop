import { Suspense, lazy } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import { TransferProvider } from './context/TransferContext.jsx';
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
    // Preserve full path + #key=&token= URL fragment when redirecting via QR/share link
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

const App = () => {
  return (
    <AuthProvider>
      <BrowserRouter>
        <TransferProvider>
          <div className="app-shell">
            <Navbar />
            <main className="main-container">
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
