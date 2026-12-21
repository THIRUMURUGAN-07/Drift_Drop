import { createContext, useContext, useEffect, useState } from 'react';
import api, { postEncryptedAuth } from '../services/api.js';
import { disconnectSocket } from '../services/socket.js';

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [token, setToken] = useState(() => localStorage.getItem('drift_drop_token'));
  const [user, setUser] = useState(() => {
    try {
      const saved = localStorage.getItem('drift_drop_user');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });
  const [loading, setLoading] = useState(Boolean(localStorage.getItem('drift_drop_token')));

  useEffect(() => {
    let active = true;
    const verifySession = async () => {
      if (!token) {
        setLoading(false);
        return;
      }

      try {
        const { data } = await api.get('/auth/me');
        if (active && data?.user) {
          setUser(data.user);
          localStorage.setItem('drift_drop_user', JSON.stringify(data.user));
        }
      } catch {
        if (active) {
          localStorage.removeItem('drift_drop_token');
          localStorage.removeItem('drift_drop_user');
          setToken(null);
          setUser(null);
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    verifySession();
    return () => {
      active = false;
    };
  }, [token]);

  const persistSession = (data) => {
    if (data?.token && data?.user) {
      localStorage.setItem('drift_drop_token', data.token);
      localStorage.setItem('drift_drop_user', JSON.stringify(data.user));
      setToken(data.token);
      setUser(data.user);
    }
    return data;
  };

  const login = async (email, password) => {
    const { data } = await postEncryptedAuth('/auth/login', { email, password });
    return persistSession(data);
  };

  const register = async (username, email, password) => {
    const { data } = await postEncryptedAuth('/auth/register', { username, email, password });
    if (data?.requiresVerification) {
      return data;
    }
    return persistSession(data);
  };

  const verifyEmailOtp = async (email, otp) => {
    const { data } = await api.post('/auth/verify-email', { email, otp });
    return persistSession(data);
  };

  const resendVerificationOtp = async (email) => {
    const { data } = await api.post('/auth/resend-verification', { email });
    return data;
  };

  const googleLogin = async (credential, username) => {
    const payload = username ? { credential, username } : { credential };
    const { data } = await api.post('/auth/google', payload);
    return persistSession(data);
  };

  const logout = () => {
    disconnectSocket();
    localStorage.removeItem('drift_drop_token');
    localStorage.removeItem('drift_drop_user');
    setToken(null);
    setUser(null);
  };

  useEffect(() => {
    const handleAuthExpired = () => {
      disconnectSocket();
      setToken(null);
      setUser(null);
    };

    window.addEventListener('driftdrop:auth-expired', handleAuthExpired);
    return () => window.removeEventListener('driftdrop:auth-expired', handleAuthExpired);
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        login,
        register,
        verifyEmailOtp,
        resendVerificationOtp,
        googleLogin,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside AuthProvider');
  }
  return ctx;
};
