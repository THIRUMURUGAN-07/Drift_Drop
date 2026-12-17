import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeft, KeyRound, Lock, LogIn, Mail, RefreshCw, UserPlus } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { DriftDropLogo } from '../components/Navbar.jsx';

const AuthPage = () => {
  const { login, register, verifyEmail, resendVerification } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [mode, setMode] = useState('login');
  const [step, setStep] = useState('credentials'); // 'credentials' | 'verify'
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [verifyEmailAddr, setVerifyEmailAddr] = useState('');
  const [otp, setOtp] = useState('');
  const [cooldown, setCooldown] = useState(0);
  const [expiryCountdown, setExpiryCountdown] = useState(600);
  const [infoMsg, setInfoMsg] = useState('');
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState([]);
  const [submitting, setSubmitting] = useState(false);

  const redirectTarget = location.state?.from || '/';

  useEffect(() => {
    if (step !== 'verify') return undefined;
    const timer = setInterval(() => {
      setCooldown((prev) => (prev > 0 ? prev - 1 : 0));
      setExpiryCountdown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(timer);
  }, [step]);

  const formatTimer = (secs) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const enterVerifyStep = (targetEmail, cooldownSecs = 60, message = '') => {
    setVerifyEmailAddr(targetEmail);
    setOtp('');
    setCooldown(Number(cooldownSecs) || 0);
    setExpiryCountdown(600);
    setInfoMsg(message || `Enter the 6-digit verification code sent to ${targetEmail}`);
    setError('');
    setFieldErrors([]);
    setStep('verify');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfoMsg('');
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
          enterVerifyStep(res.email || email.trim(), res.cooldownSeconds ?? 60, res.message);
        } else {
          navigate(redirectTarget, { replace: true });
        }
      }
    } catch (err) {
      const resData = err.response?.data;
      if (resData?.requiresVerification) {
        enterVerifyStep(
          resData.email || email.trim(),
          resData.cooldownSeconds ?? 0,
          resData.message
        );
      } else {
        setError(resData?.message || 'Authentication failed. Please check your details.');
        setFieldErrors(Array.isArray(resData?.errors) ? resData.errors : []);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifySubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfoMsg('');

    const cleanedOtp = otp.replace(/\D/g, '').slice(0, 6);
    if (cleanedOtp.length !== 6) {
      setError('Enter the complete 6-digit numeric verification code.');
      return;
    }

    setSubmitting(true);
    try {
      await verifyEmail(verifyEmailAddr, cleanedOtp);
      navigate(redirectTarget, { replace: true });
    } catch (err) {
      setError(err.response?.data?.message || 'Verification failed. Check your code and try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResend = async () => {
    if (cooldown > 0 || submitting) return;
    setError('');
    setInfoMsg('');
    setSubmitting(true);
    try {
      const res = await resendVerification(verifyEmailAddr);
      setCooldown(res.cooldownSeconds ?? 60);
      setExpiryCountdown(600);
      setInfoMsg(res.message || 'A fresh verification code has been sent.');
    } catch (err) {
      const retryAfter = err.response?.data?.retryAfterSeconds;
      if (retryAfter) setCooldown(retryAfter);
      setError(err.response?.data?.message || 'Unable to resend verification code.');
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
          <h1 style={{ fontSize: '1.35rem', fontWeight: 700, color: '#FFFFFF' }}>
            Drift Drop
          </h1>
          <p style={{ fontSize: '0.84rem', color: '#737373', marginTop: '0.25rem' }}>
            Zero-knowledge peer-to-peer encrypted file transfers
          </p>
          <div style={{ marginTop: '0.75rem' }}>
            <span className="crypto-badge">
              <Lock size={12} />
              END-TO-END ENCRYPTED WORKSPACE
            </span>
          </div>
        </div>

        {step === 'verify' ? (
          <form onSubmit={handleVerifySubmit} style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
            <div className="card-elevated" style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <Mail size={18} style={{ color: '#FFFFFF', flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <p style={{ fontSize: '0.88rem', fontWeight: 600, color: '#FFFFFF' }}>
                  Verify Email Address
                </p>
                <p className="mono" style={{ fontSize: '0.76rem', color: '#A3A3A3', wordBreak: 'break-all' }}>
                  {verifyEmailAddr}
                </p>
              </div>
            </div>

            {infoMsg && <div className="alert-info">{infoMsg}</div>}

            <div className="field-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="field-label" htmlFor="verify-otp">
                  6-Digit Verification Code
                </label>
                <span className="mono" style={{ fontSize: '0.72rem', color: '#737373' }}>
                  EXPIRES {formatTimer(expiryCountdown)}
                </span>
              </div>
              <input
                id="verify-otp"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                className="input input-mono"
                placeholder="000000"
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                maxLength={6}
                required
                style={{
                  textAlign: 'center',
                  fontSize: '1.35rem',
                  fontWeight: 700,
                  letterSpacing: '0.45em',
                }}
              />
            </div>

            {error && <div className="alert-error">{error}</div>}

            <button type="submit" className="btn-primary" disabled={submitting}>
              <KeyRound size={15} />
              <span>{submitting ? 'Verifying…' : 'Verify & Enter'}</span>
            </button>

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn-secondary"
                disabled={cooldown > 0 || submitting}
                onClick={handleResend}
                style={{ fontSize: '0.78rem', padding: '0.45rem 0.8rem' }}
              >
                <RefreshCw size={13} />
                <span>{cooldown > 0 ? `Resend Code (${cooldown}s)` : 'Resend Code'}</span>
              </button>

              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  setStep('credentials');
                  setError('');
                  setInfoMsg('');
                }}
                style={{ fontSize: '0.78rem', padding: '0.45rem 0.8rem' }}
              >
                <ArrowLeft size={13} />
                <span>Change Email</span>
              </button>
            </div>
          </form>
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
                    : 'Create Verified Account'}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
};

export default AuthPage;
