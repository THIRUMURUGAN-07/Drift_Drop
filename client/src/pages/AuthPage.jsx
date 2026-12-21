import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { GoogleLogin } from '@react-oauth/google';
import { ArrowLeft, CheckCircle2, Lock, LogIn, MailCheck, RefreshCw, UserPlus } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { DriftDropLogo } from '../components/Navbar.jsx';

const HAS_GOOGLE_CLIENT = Boolean((import.meta.env.VITE_GOOGLE_CLIENT_ID || '').trim());

const AuthPage = () => {
  const { login, register, verifyEmailOtp, resendVerificationOtp, googleLogin } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [mode, setMode] = useState('login');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [pendingEmail, setPendingEmail] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [infoMessage, setInfoMessage] = useState('');
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  const redirectTarget = location.state?.from || '/';

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const timer = setInterval(() => {
      setResendCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldown]);

  const enterOtpStep = (targetEmail, message = '', cooldown = 60) => {
    setPendingEmail(targetEmail);
    setOtp('');
    setInfoMessage(message || `Enter the 6-digit code sent to ${targetEmail}`);
    setError('');
    setFieldErrors([]);
    setResendCooldown(cooldown);
  };

  const handleGoogleSuccess = async (credentialResponse) => {
    const credential = credentialResponse?.credential;
    if (!credential) {
      setError('Google Sign-In did not return a credential token.');
      return;
    }

    setError('');
    setInfoMessage('');
    setFieldErrors([]);
    setSubmitting(true);
    try {
      const trimmedUser = mode === 'register' ? username.trim() : '';
      await googleLogin(
        credential,
        /^[a-zA-Z0-9_]{3,30}$/.test(trimmedUser) ? trimmedUser : undefined
      );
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
    setInfoMessage('');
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
        navigate(redirectTarget, { replace: true });
      } else {
        const res = await register(username, email, password);
        if (res?.requiresVerification) {
          enterOtpStep(
            res.email || email,
            res.message || 'Verification code sent to your email.',
            res.resendAvailableIn || 60
          );
          return;
        }
        navigate(redirectTarget, { replace: true });
      }
    } catch (err) {
      const resData = err.response?.data;
      if (resData?.requiresVerification && (resData.email || email)) {
        enterOtpStep(
          resData.email || email,
          resData.message || 'Please verify your email to continue.',
          0
        );
        return;
      }
      setError(resData?.message || 'Authentication failed. Please check your details.');
      setFieldErrors(Array.isArray(resData?.errors) ? resData.errors : []);
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyOtp = async (e) => {
    e.preventDefault();
    const cleanedOtp = otp.replace(/\D/g, '').slice(0, 6);
    if (cleanedOtp.length !== 6) {
      setError('Enter the full 6-digit verification code.');
      return;
    }

    setError('');
    setInfoMessage('');
    setSubmitting(true);
    try {
      await verifyEmailOtp(pendingEmail, cleanedOtp);
      navigate(redirectTarget, { replace: true });
    } catch (err) {
      setError(err.response?.data?.message || 'Verification failed. Please check the code.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResendOtp = async () => {
    if (!pendingEmail || resendCooldown > 0) return;
    setError('');
    setInfoMessage('');
    setSubmitting(true);
    try {
      const data = await resendVerificationOtp(pendingEmail);
      setInfoMessage(data?.message || 'A new 6-digit verification code has been sent.');
      setResendCooldown(data?.resendAvailableIn || 60);
    } catch (err) {
      const resData = err.response?.data;
      if (resData?.retryAfterSeconds) {
        setResendCooldown(resData.retryAfterSeconds);
      }
      setError(resData?.message || 'Unable to resend verification code right now.');
    } finally {
      setSubmitting(false);
    }
  };

  const renderGoogleButton = () => (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.75rem', width: '100%' }}>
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
    </div>
  );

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
          <p style={{ fontSize: '0.84rem', color: '#4E4B4B', marginTop: '0.25rem' }}>
            Zero-knowledge peer-to-peer encrypted file transfers
          </p>
          <div style={{ marginTop: '0.75rem' }}>
            <span className="crypto-badge">
              <Lock size={12} />
              END-TO-END ENCRYPTED WORKSPACE
            </span>
          </div>
        </div>

        {pendingEmail ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div style={{ textAlign: 'center' }}>
              <span className="crypto-badge" style={{ marginBottom: '0.55rem' }}>
                <MailCheck size={13} />
                EMAIL VERIFICATION
              </span>
              <h2 className="section-title">Verify Your Email</h2>
              <p className="section-subtitle" style={{ marginTop: '0.2rem', overflowWrap: 'anywhere' }}>
                Sent to <strong style={{ color: '#080E1E' }}>{pendingEmail}</strong>
              </p>
            </div>

            {infoMessage && (
              <div className="alert-info" style={{ textAlign: 'center', fontSize: '0.82rem' }}>
                {infoMessage}
              </div>
            )}

            <form onSubmit={handleVerifyOtp} style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}>
              <div className="field-group">
                <label className="field-label" htmlFor="otp-code-input" style={{ textAlign: 'center' }}>
                  6-Digit Verification Code
                </label>
                <input
                  id="otp-code-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  className="input input-mono"
                  placeholder="000000"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  style={{
                    textAlign: 'center',
                    fontSize: '1.35rem',
                    fontWeight: 700,
                    letterSpacing: '0.35em',
                    padding: '0.8rem 1rem',
                  }}
                  required
                />
              </div>

              {error && (
                <div className="alert-error">
                  <p style={{ fontWeight: 500 }}>{error}</p>
                </div>
              )}

              <button type="submit" className="btn-primary" disabled={submitting || otp.length !== 6}>
                <CheckCircle2 size={16} />
                <span>{submitting ? 'Verifying…' : 'Verify & Enter Workspace'}</span>
              </button>
            </form>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary"
                disabled={submitting || resendCooldown > 0}
                onClick={handleResendOtp}
                style={{ padding: '0.45rem 0.9rem', fontSize: '0.78rem' }}
              >
                <RefreshCw size={13} />
                <span>{resendCooldown > 0 ? `Resend in ${resendCooldown}s` : 'Resend Code'}</span>
              </button>

              <button
                type="button"
                className="btn-secondary"
                disabled={submitting}
                onClick={() => {
                  setPendingEmail('');
                  setOtp('');
                  setError('');
                  setInfoMessage('');
                }}
                style={{ padding: '0.45rem 0.9rem', fontSize: '0.78rem' }}
              >
                <ArrowLeft size={13} />
                <span>Back / Change Email</span>
              </button>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem', width: '100%' }}>
              <div style={{ flex: 1, height: '1px', background: 'rgba(8, 14, 30, 0.14)' }} />
              <span className="mono" style={{ fontSize: '0.68rem', color: '#4E4B4B' }}>
                OR VERIFY INSTANTLY
              </span>
              <div style={{ flex: 1, height: '1px', background: 'rgba(8, 14, 30, 0.14)' }} />
            </div>

            {renderGoogleButton()}
          </div>
        ) : (
          <>
            <div className="workspace-tabs" style={{ width: '100%', marginBottom: '1.25rem' }}>
              <button
                type="button"
                className={`workspace-tab ${mode === 'login' ? 'active' : ''}`}
                style={{ flex: 1, justifyContent: 'center' }}
                onClick={() => {
                  setMode('login');
                  setError('');
                  setInfoMessage('');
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
                  setInfoMessage('');
                  setFieldErrors([]);
                }}
              >
                <UserPlus size={15} />
                <span>Register</span>
              </button>
            </div>

            <div style={{ marginBottom: '1.1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              {renderGoogleButton()}

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.75rem',
                  width: '100%',
                  marginTop: '0.2rem',
                }}
              >
                <div style={{ flex: 1, height: '1px', background: 'rgba(8, 14, 30, 0.14)' }} />
                <span className="mono" style={{ fontSize: '0.7rem', color: '#4E4B4B' }}>
                  OR CONTINUE WITH EMAIL
                </span>
                <div style={{ flex: 1, height: '1px', background: 'rgba(8, 14, 30, 0.14)' }} />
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
          </>
        )}
      </div>
    </div>
  );
};

export default AuthPage;
