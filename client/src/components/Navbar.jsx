import { Link } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';

export const DriftDropLogo = ({ size = 20 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
  >
    <defs>
      <linearGradient id="dd-emblem-grad" x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stopColor="#059669" />
        <stop offset="50%" stopColor="#10B981" />
        <stop offset="100%" stopColor="#34D399" />
      </linearGradient>
    </defs>
    <rect
      x="3"
      y="3"
      width="58"
      height="58"
      rx="14"
      fill="#03120A"
      stroke="url(#dd-emblem-grad)"
      strokeWidth="3.5"
    />
    <path
      d="M15 25.5C21.5 18 32 18 39.5 23L47 17.5L44.5 30.5L31.5 29.5L35 26C30 23 23 23.5 18.5 28.5L15 25.5Z"
      fill="url(#dd-emblem-grad)"
    />
    <path
      d="M49 38.5C42.5 46 32 46 24.5 41L17 46.5L19.5 33.5L32.5 34.5L29 38C34 41 41 40.5 45.5 35.5L49 38.5Z"
      fill="url(#dd-emblem-grad)"
      fillOpacity="0.88"
    />
  </svg>
);

const Navbar = () => {
  const { user, logout } = useAuth();

  return (
    <header className="navbar">
      <div className="navbar-inner">
        <Link to="/" className="brand-link">
          <DriftDropLogo size={32} />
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
              className="btn-secondary"
              onClick={logout}
              aria-label="Log out"
              style={{ padding: '0.42rem 0.8rem', fontSize: '0.8rem' }}
            >
              <LogOut size={15} />
              <span>Logout</span>
            </button>
          </div>
        )}
      </div>
    </header>
  );
};

export default Navbar;
