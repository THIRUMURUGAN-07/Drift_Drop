import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { GoogleLogin } from '@react-oauth/google';
import { Lock, LogIn, UserPlus } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { DriftDropLogo } from '../components/Navbar.jsx';

const HAS_GOOGLE_CLIENT = Boolean((import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim());

const AuthPage = () => {
  const { login, register, googleLogin } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [mode, setMode] = useState('login');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  const redirectTarget = location.state?.from || '/';

  const handleGoogleSuccess = async (credentialResponse) => {
    const credential = credentialResponse?.credential;
    if (!credential) {
      setError('Google Sign-In did not return a credential token.');
      return;
    }

    setError('');
    setFieldErrors([]);
    setSubmitting(true);
    try {
      const trimmedUser = mode === 'register' ? username.trim() : '';
      await googleLogin(credential, /^[a-zA-Z0-9_]{3,30}$/.test(trimmedUser) ? trimmedUser : undefined);
      navigate(redirectTarget, { replace: true });
    } catch (err) {
      setError(err.response?.data?.message || 'Google Sign-In failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setFieldErrors([]);

    if (mode === 'register') {
      const trimmedUser = username.trim();
      if (!/^[a-zA-Z0-9_]{3,30}$/.test(trimmedUser)) {
        setError('Username must be 3–30 characters (letters, numbers, and underscores only).');
        return;
      }
      if (!/^(?=.*[A-Za-z])(?=.*\d).{8,}$/.test(password)) {
        setError('Password must be at least 8 characters and include both letters and numbers.');
        return;
      }
    }

    setSubmitting(true);

    try {
      if (mode === 'login') {
        await login(email, password);
      } else {
        await register(username, email, password);
      }
      navigate(redirectTarget, { replace: true });
    } catch (err) {
      const resData = err.response?.data;
      setError(resData?.message || 'Authentication failed. Please check your details.');
      setFieldErrors(Array.isArray(resData?.errors) ? resData.errors : []);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-wrapper">
      <div className="card auth-card">
        <div style={{ textAlign: 'center', marginBottom: '1.5rem' }}>
          <div style={{ display: 'inline-flex', margin: '0 auto 0.9rem' }}>
            <DriftDropLogo size={48} />
          </div>
          <h1 style={{ fontSize: '1.35rem', fontWeight: 700, color: '#080E1E' }}>
            Drift Drop
          </h1>
          <p style={{ fontSize: '0.84rem', color: '#64748B', marginTop: '0.25rem' }}>
            Zero-knowledge peer-to-peer encrypted file transfers
          </p>
          <div style={{ marginTop: '0.75rem' }}>
            <span className="crypto-badge">
              <Lock size={12} />
              END-TO-END ENCRYPTED WORKSPACE
            </span>
          </div>
        </div>

        <div className="workspace-tabs" style={{ width: '100%', marginBottom: '1.25rem' }}>
          <button
            type="button"
            className={`workspace-tab ${mode === 'login' ? 'active' : ''}`}
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => {
              setMode('login');
              setError('');
              setFieldErrors([]);
            }}
          >
            <LogIn size={15} />
            <span>Sign In</span>
          </button>
          <button
            type="button"
            className={`workspace-tab ${mode === 'register' ? 'active' : ''}`}
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => {
              setMode('register');
              setError('');
              setFieldErrors([]);
            }}
          >
            <UserPlus size={15} />
            <span>Register</span>
          </button>
        </div>

        {/* Google Sign-In Section */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem', marginBottom: '1.1rem' }}>
          {HAS_GOOGLE_CLIENT ? (
            <div style={{ display: 'flex', justifyContent: 'center', width: '100%' }}>
              <GoogleLogin
                onSuccess={handleGoogleSuccess}
                onError={() => setError('Google Sign-In popup failed or was cancelled.')}
                theme="filled_black"
                shape="pill"
                size="large"
                text="continue_with"
              />
            </div>
          ) : (
            <div className="alert-info" style={{ width: '100%', textAlign: 'center', fontSize: '0.78rem' }}>
              Google Sign-In unavailable (VITE_GOOGLE_CLIENT_ID not configured).
            </div>
          )}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.75rem',
              width: '100%',
              marginTop: '0.2rem',
            }}
          >
            <div style={{ flex: 1, height: '1px', background: 'rgba(15, 23, 42, 0.12)' }} />
            <span className="mono" style={{ fontSize: '0.7rem', color: '#64748B' }}>
              OR CONTINUE WITH EMAIL
            </span>
            <div style={{ flex: 1, height: '1px', background: 'rgba(15, 23, 42, 0.12)' }} />
          </div>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '0.95rem' }}>
          {mode === 'register' && (
            <div className="field-group">
              <label className="field-label" htmlFor="auth-username">
                Username
              </label>
              <input
                id="auth-username"
                type="text"
                className="input"
                placeholder="alex_dev"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                required
                minLength={3}
                maxLength={30}
              />
            </div>
          )}

          <div className="field-group">
            <label className="field-label" htmlFor="auth-email">
              Email Address
            </label>
            <input
              id="auth-email"
              type="email"
              className="input"
              placeholder="alex@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="auth-password">
              Password
            </label>
            <input
              id="auth-password"
              type="password"
              className="input"
              placeholder={mode === 'register' ? 'Min 8 chars, letters & numbers' : 'Enter password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={mode === 'register' ? 8 : 1}
            />
          </div>

          {error && (
            <div className="alert-error">
              <p style={{ fontWeight: 500 }}>{error}</p>
              {fieldErrors.length > 0 && (
                <ul style={{ marginTop: '0.35rem', paddingLeft: '1.1rem', fontSize: '0.79rem' }}>
                  {fieldErrors.map((fe, idx) => (
                    <li key={`${fe.field}-${idx}`}>{fe.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <button type="submit" className="btn-primary" disabled={submitting} style={{ marginTop: '0.25rem' }}>
            {submitting
              ? 'Securing Credentials…'
              : mode === 'login'
                ? 'Sign In to Workspace'
                : 'Create Encrypted Account'}
          </button>
        </form>
      </div>
    </div>
  );
};

export default AuthPage;
