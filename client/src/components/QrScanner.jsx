import { useEffect, useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Html5Qrcode } from 'html5-qrcode';
import { ArrowRight, Camera, CameraOff, Link2 } from 'lucide-react';
import { parseShareLink } from '../utils/crypto.js';
import { useTransfer } from '../context/TransferContext.jsx';

const QrScanner = () => {
  const navigate = useNavigate();
  const { clearLeftRoomGuard } = useTransfer();
  const readerId = useId().replace(/:/g, '_');
  const scannerRef = useRef(null);

  const [scanning, setScanning] = useState(false);
  const [manualUrl, setManualUrl] = useState('');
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
        err?.message || 'Unable to access camera. Paste the encrypted share link below instead.'
      );
    }
  };

  const handleManualSubmit = (e) => {
    e.preventDefault();
    navigateFromShareInput(manualUrl);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.1rem' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
        }}
      >
        <div>
          <h3 style={{ fontSize: '0.98rem', fontWeight: 600, color: '#FFFFFF' }}>
            Scan Sender QR Code
          </h3>
          <p style={{ fontSize: '0.8rem', color: '#737373' }}>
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
          <div style={{ padding: '2rem', textAlign: 'center', color: '#737373', fontSize: '0.84rem' }}>
            Camera preview is idle. Click <strong style={{ color: '#FFFFFF' }}>Start Camera</strong> to scan a QR code.
          </div>
        )}
      </div>

      <form onSubmit={handleManualSubmit} className="field-group">
        <label className="field-label" htmlFor="manual-share-link">
          Or paste encrypted long-range share link
        </label>
        <div style={{ display: 'flex', gap: '0.6rem' }}>
          <div style={{ position: 'relative', flex: 1 }}>
            <Link2
              size={15}
              style={{
                position: 'absolute',
                left: '0.85rem',
                top: '50%',
                transform: 'translateY(-50%)',
                color: '#737373',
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
