import { useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Html5Qrcode } from 'html5-qrcode';
import { ArrowRight, Camera, CameraOff, KeyRound, Link2 } from 'lucide-react';
import { parseShareLink } from '../utils/crypto.js';
import { useTransfer } from '../context/TransferContext.jsx';

const formatCodeInput = (value) => {
  const cleaned = String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
  if (cleaned.length > 4) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
};

const QrScanner = () => {
  const navigate = useNavigate();
  const { clearLeftRoomGuard, joinRoomByShortCode } = useTransfer();
  const readerId = useId().replace(/:/g, '_');
  const scannerRef = useRef(null);

  const [scanning, setScanning] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
  const [roomCodeInput, setRoomCodeInput] = useState('');
  const [codeBusy, setCodeBusy] = useState(false);
  const [error, setError] = useState('');

  const stopScanner = async () => {
    const instance = scannerRef.current;
    if (instance) {
      try {
        if (instance.isScanning) {
          await instance.stop();
        }
        await instance.clear();
      } catch {
        // Ignore cleanup errors when camera stream is already stopped
      }
      scannerRef.current = null;
    }
    setScanning(false);
  };

  useEffect(() => {
    return () => {
      stopScanner();
    };
  }, []);

  const navigateFromShareInput = (rawText) => {
    const parsed = parseShareLink(rawText);
    if (!parsed || !parsed.sessionId) {
      setError('Invalid Drift Drop link or QR payload. Expected /receive/<session-id>#key=...&token=...');
      return false;
    }
    if (!parsed.key || !parsed.token) {
      setError('This link is missing the required private #key= or &token= fragment.');
      return false;
    }

    setError('');
    clearLeftRoomGuard(parsed.sessionId);
    navigate(`/receive/${parsed.sessionId}#key=${parsed.key}&token=${parsed.token}`);
    return true;
  };

  const startScanner = async () => {
    setError('');
    try {
      const html5QrCode = new Html5Qrcode(readerId);
      scannerRef.current = html5QrCode;
      setScanning(true);

      await html5QrCode.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        async (decodedText) => {
          const ok = navigateFromShareInput(decodedText);
          if (ok) {
            await stopScanner();
          }
        },
        () => {}
      );
    } catch (err) {
      setScanning(false);
      setError(
        err?.message || 'Unable to access camera. Use Room Code or share link below instead.'
      );
    }
  };

  const handleManualSubmit = (e) => {
    e.preventDefault();
    navigateFromShareInput(manualUrl);
  };

  const handleCodeSubmit = async (e) => {
    e.preventDefault();
    const cleaned = roomCodeInput.replace(/[^A-Z0-9]/g, '');
    if (cleaned.length !== 8) {
      setError('Enter the full 8-character Room Code (XXXX-XXXX).');
      return;
    }

    setError('');
    setCodeBusy(true);
    try {
      await stopScanner();
      const targetSessionId = await joinRoomByShortCode(roomCodeInput);
      if (targetSessionId) {
        navigate(`/receive/${targetSessionId}`);
      }
    } catch (err) {
      setError(err.response?.data?.message || err.message || 'Unable to join room with that code');
    } finally {
      setCodeBusy(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      {/* Short Room Code Join */}
      <form onSubmit={handleCodeSubmit} className="card-elevated" style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem' }}>
          <KeyRound size={15} style={{ color: '#080E1E' }} />
          <label className="field-label" htmlFor="join-room-code" style={{ margin: 0, color: '#080E1E' }}>
            Join with Room Code
          </label>
        </div>
        <p style={{ fontSize: '0.78rem', color: '#4E4B4B' }}>
          Enter the 8-character code shown on the sender&apos;s screen (e.g., ABCD-EF23)
        </p>
        <div className="search-pill-bar">
          <KeyRound size={15} style={{ color: '#DEDCDC', flexShrink: 0 }} />
          <input
            id="join-room-code"
            type="text"
            className="search-pill-input input-mono"
            placeholder="XXXX-XXXX"
            value={roomCodeInput}
            onChange={(e) => setRoomCodeInput(formatCodeInput(e.target.value))}
            maxLength={9}
            style={{ letterSpacing: '0.16em', fontWeight: 700, fontSize: '0.96rem' }}
          />
          <button type="submit" className="search-pill-submit" disabled={codeBusy} style={{ gap: '0.35rem' }}>
            <span>{codeBusy ? 'Joining…' : 'Join Room'}</span>
            <ArrowRight size={14} />
          </button>
        </div>
      </form>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
        }}
      >
        <div>
          <h3 style={{ fontSize: '0.98rem', fontWeight: 700, color: '#080E1E' }}>
            Scan Sender QR Code
          </h3>
          <p style={{ fontSize: '0.8rem', color: '#4E4B4B' }}>
            Point your camera at the sender&apos;s QR modal for instant LAN pairing
          </p>
        </div>

        <button
          type="button"
          className={scanning ? 'btn-danger' : 'btn-secondary'}
          onClick={scanning ? stopScanner : startScanner}
        >
          {scanning ? <CameraOff size={16} /> : <Camera size={16} />}
          <span>{scanning ? 'Stop Camera' : 'Start Camera'}</span>
        </button>
      </div>

      <div className="scanner-box" style={{ display: scanning ? 'block' : 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div id={readerId} style={{ width: '100%' }} />
        {!scanning && (
          <div style={{ padding: '2rem', textAlign: 'center', color: '#4E4B4B', fontSize: '0.84rem' }}>
            Camera preview is idle. Click <strong style={{ color: '#080E1E' }}>Start Camera</strong> to scan a QR code.
          </div>
        )}
      </div>

      <form onSubmit={handleManualSubmit} className="field-group">
        <label className="field-label" htmlFor="manual-share-link">
          Or paste encrypted long-range share link
        </label>
        <div style={{ display: 'flex', gap: '0.6rem', flexWrap: 'wrap' }}>
          <div style={{ position: 'relative', flex: '1 1 200px', minWidth: 0 }}>
            <Link2
              size={15}
              style={{
                position: 'absolute',
                left: '0.85rem',
                top: '50%',
                transform: 'translateY(-50%)',
                color: '#4E4B4B',
              }}
            />
            <input
              id="manual-share-link"
              type="text"
              className="input input-mono"
              style={{ paddingLeft: '2.3rem' }}
              placeholder="https://.../receive/<sessionId>#key=...&token=..."
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
            />
          </div>
          <button type="submit" className="btn-primary">
            <span>Connect</span>
            <ArrowRight size={16} />
          </button>
        </div>
      </form>

      {error && <div className="alert-error">{error}</div>}
    </div>
  );
};

export default QrScanner;
