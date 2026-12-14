import { Link } from 'react-router-dom';
import { LogOut, ShieldCheck } from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';

const Navbar = () => {
  const { user, logout } = useAuth();

  return (
    <header className="navbar">
      <div className="navbar-inner">
        <Link to="/" className="brand-link">
          <span className="brand-mark" aria-hidden="true">
            <ShieldCheck size={18} strokeWidth={2.3} />
          </span>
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
