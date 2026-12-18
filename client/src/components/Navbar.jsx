import { Link } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';

export const DriftDropLogo = ({ size = 34 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
  >
    <rect x="2" y="2" width="60" height="60" rx="16" fill="#080E1E" />
    <path
      d="M16 24H37L31.5 18.5L34.5 15.5L46 27L34.5 38.5L31.5 35.5L37 30H16V24Z"
      fill="#A9D3FF"
    />
    <path
      d="M48 40H27L32.5 45.5L29.5 48.5L18 37L29.5 25.5L32.5 28.5L27 34H48V40Z"
      fill="#A9D3FF"
      fillOpacity="0.78"
    />
  </svg>
);

const Navbar = () => {
  const { user, logout } = useAuth();

  return (
    <div className="navbar-wrap">
      <header className="navbar">
        <div className="navbar-inner">
          <Link to="/dashboard" className="brand-link">
            <DriftDropLogo size={34} />
            <span>Drift Drop</span>
          </Link>

          {user && (
            <div className="nav-user-group">
              <span className="user-badge" title={user.email}>
                <span className="user-dot" />
                @{user.username}
              </span>
              <button
                type="button"
                className="btn-primary"
                onClick={logout}
                aria-label="Log out"
                style={{ padding: '0.45rem 0.95rem', fontSize: '0.8rem' }}
              >
                <LogOut size={14} />
                <span>Logout</span>
              </button>
            </div>
          )}
        </div>
      </header>
    </div>
  );
};

export default Navbar;
