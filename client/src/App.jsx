import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import Navbar from './components/Navbar.jsx';
import AuthPage from './pages/AuthPage.jsx';
import DashboardPage from './pages/DashboardPage.jsx';
import ReceivePage from './pages/ReceivePage.jsx';

const ProtectedRoute = ({ children }) => {
  const { user, loading } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="main-container" style={{ textAlign: 'center', paddingTop: '4rem' }}>
        <p className="mono" style={{ color: '#86EFAC' }}>
          INITIALIZING ENCRYPTED SESSION…
        </p>
      </div>
    );
  }

  if (!user) {
    // Preserve full path + #key= URL fragment when redirecting via QR/share link
    const fullTarget = `${location.pathname}${location.search}${location.hash}`;
    return <Navigate to="/auth" replace state={{ from: fullTarget }} />;
  }

  return children;
};

const PublicOnlyRoute = ({ children }) => {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (user) return <Navigate to="/" replace />;
  return children;
};

const App = () => {
  return (
    <AuthProvider>
      <BrowserRouter>
        <div className="app-shell">
          <Navbar />
          <main className="main-container">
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
                path="/receive/:sessionId"
                element={
                  <ProtectedRoute>
                    <ReceivePage />
                  </ProtectedRoute>
                }
              />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </main>
        </div>
      </BrowserRouter>
    </AuthProvider>
  );
};

export default App;
