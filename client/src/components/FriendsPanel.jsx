import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Check,
  Search,
  Send,
  Trash2,
  UserCheck,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import api from '../services/api.js';
import { useTransfer } from '../context/TransferContext.jsx';

const FriendsPanel = () => {
  const navigate = useNavigate();
  const {
    friends,
    incomingRequests,
    outgoingRequests,
    friendsLoading,
    fetchFriends,
    connectWithOnlineFriend,
    sessionId,
  } = useTransfer();

  const [query, setQuery] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');

  const handleSearch = async (e) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchResults([]);
      return;
    }

    setSearching(true);
    setError('');
    setFeedback('');
    try {
      const { data } = await api.get('/friends/search', { params: { q: trimmed } });
      setSearchResults(data.users || []);
      if ((data.users || []).length === 0) {
        setFeedback(`No verified users matching "${trimmed}"`);
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Unable to search users');
    } finally {
      setSearching(false);
    }
  };

  const handleSendRequest = async (recipientId, username) => {
    setBusyId(recipientId);
    setError('');
    setFeedback('');
    try {
      await api.post('/friends/request', { recipientId });
      setFeedback(`Friend request sent to @${username}`);
      setSearchResults((prev) =>
        prev.map((u) => (u.id === recipientId ? { ...u, relationStatus: 'PENDING_OUTGOING' } : u))
      );
      await fetchFriends();
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to send friend request');
    } finally {
      setBusyId('');
    }
  };

  const handleRespond = async (friendshipId, action) => {
    setBusyId(friendshipId);
    setError('');
    setFeedback('');
    try {
      const { data } = await api.patch(`/friends/${friendshipId}/respond`, { action });
      setFeedback(data.message || 'Updated');
      await fetchFriends();
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to respond to request');
    } finally {
      setBusyId('');
    }
  };

  const handleRemove = async (friendshipId) => {
    setBusyId(friendshipId);
    setError('');
    setFeedback('');
    try {
      await api.delete(`/friends/${friendshipId}`);
      await fetchFriends();
    } catch (err) {
      setError(err.response?.data?.message || 'Failed to remove friend');
    } finally {
      setBusyId('');
    }
  };

  const handleDirectConnect = async (friend) => {
    if (sessionId) {
      setError('Close or leave your current room before starting a new direct friend room.');
      return;
    }

    setBusyId(friend.user.id);
    setError('');
    setFeedback('');
    try {
      const newSessionId = await connectWithOnlineFriend(friend.user.id);
      if (newSessionId) {
        navigate(`/room/${newSessionId}`);
      }
    } catch (err) {
      setError(err.response?.data?.message || 'Unable to start direct friend connection');
    } finally {
      setBusyId('');
    }
  };

  return (
    <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
      <div className="section-header" style={{ marginBottom: 0 }}>
        <div>
          <h2 className="section-title">Online Friends &amp; Direct Share</h2>
          <p className="section-subtitle">
            Connect one-click with accepted online friends — no QR or link required
          </p>
        </div>
        <span className="crypto-badge">
          <Users size={12} />
          {friends.filter((f) => f.isOnline).length} ONLINE
        </span>
      </div>

      {/* Username search */}
      <form onSubmit={handleSearch} className="field-group">
        <label className="field-label" htmlFor="friend-search-input">
          Find Verified Users by Username
        </label>
        <div style={{ display: 'flex', gap: '0.55rem' }}>
          <div style={{ position: 'relative', flex: 1 }}>
            <Search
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
              id="friend-search-input"
              type="text"
              className="input"
              style={{ paddingLeft: '2.3rem' }}
              placeholder="Search username…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <button type="submit" className="btn-secondary" disabled={searching}>
            <span>{searching ? 'Searching…' : 'Search'}</span>
          </button>
        </div>
      </form>

      {error && <div className="alert-error">{error}</div>}
      {feedback && <div className="alert-info">{feedback}</div>}

      {/* Search Results */}
      {searchResults.length > 0 && (
        <div className="card-elevated" style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
          <p className="mono" style={{ fontSize: '0.73rem', color: '#A3A3A3' }}>
            SEARCH RESULTS
          </p>
          {searchResults.map((u) => (
            <div
              key={u.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                paddingTop: '0.45rem',
                borderTop: '1px solid #262626',
              }}
            >
              <span className="mono" style={{ fontSize: '0.85rem', color: '#FFFFFF' }}>
                @{u.username}
              </span>
              {u.relationStatus === 'ACCEPTED' ? (
                <span className="status-pill completed">
                  <UserCheck size={12} />
                  FRIEND
                </span>
              ) : u.relationStatus === 'PENDING_OUTGOING' ? (
                <span className="status-pill">REQUEST SENT</span>
              ) : u.relationStatus === 'PENDING_INCOMING' ? (
                <span className="status-pill active">PENDING APPROVAL</span>
              ) : (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busyId === u.id}
                  onClick={() => handleSendRequest(u.id, u.username)}
                  style={{ padding: '0.38rem 0.75rem', fontSize: '0.78rem' }}
                >
                  <UserPlus size={14} />
                  <span>Add Friend</span>
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Incoming Friend Requests */}
      {incomingRequests.length > 0 && (
        <div className="card-elevated" style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
          <p className="mono" style={{ fontSize: '0.73rem', color: '#FFFFFF' }}>
            INCOMING FRIEND REQUESTS ({incomingRequests.length})
          </p>
          {incomingRequests.map((reqItem) => (
            <div
              key={reqItem.friendshipId}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                paddingTop: '0.45rem',
                borderTop: '1px solid #262626',
              }}
            >
              <span className="mono" style={{ fontSize: '0.85rem', color: '#FFFFFF' }}>
                @{reqItem.user.username}
              </span>
              <div style={{ display: 'flex', gap: '0.45rem' }}>
                <button
                  type="button"
                  className="btn-primary"
                  disabled={busyId === reqItem.friendshipId}
                  onClick={() => handleRespond(reqItem.friendshipId, 'ACCEPT')}
                  style={{ padding: '0.35rem 0.7rem', fontSize: '0.76rem' }}
                >
                  <Check size={13} />
                  <span>Accept</span>
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busyId === reqItem.friendshipId}
                  onClick={() => handleRespond(reqItem.friendshipId, 'DECLINE')}
                  style={{ padding: '0.35rem 0.65rem', fontSize: '0.76rem' }}
                >
                  <X size={13} />
                  <span>Decline</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Accepted Friends List */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
        <p className="mono" style={{ fontSize: '0.73rem', color: '#A3A3A3' }}>
          ACCEPTED FRIENDS ({friends.length})
        </p>

        {friendsLoading && friends.length === 0 ? (
          <p className="mono" style={{ color: '#737373', fontSize: '0.82rem' }}>
            LOADING FRIENDS…
          </p>
        ) : friends.length === 0 ? (
          <div
            style={{
              padding: '1.5rem 1rem',
              textAlign: 'center',
              color: '#737373',
              fontSize: '0.84rem',
              border: '1px dashed #262626',
              borderRadius: '8px',
            }}
          >
            No friends added yet. Search a verified username above to connect.
          </div>
        ) : (
          friends.map((friend) => (
            <div
              key={friend.friendshipId}
              className="history-item"
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '0.65rem', minWidth: 0 }}>
                <span
                  style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    backgroundColor: friend.isOnline ? '#FFFFFF' : '#404040',
                    flexShrink: 0,
                  }}
                />
                <span className="mono" style={{ fontSize: '0.88rem', color: '#FFFFFF', fontWeight: 600 }}>
                  @{friend.user.username}
                </span>
                <span className={`status-pill ${friend.isOnline ? 'completed' : ''}`}>
                  {friend.isOnline ? 'Online' : 'Offline'}
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexShrink: 0 }}>
                {friend.isOnline && (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busyId === friend.user.id}
                    onClick={() => handleDirectConnect(friend)}
                    style={{ padding: '0.42rem 0.85rem', fontSize: '0.78rem' }}
                  >
                    <Send size={13} />
                    <span>{busyId === friend.user.id ? 'Inviting…' : 'Connect / Send File'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busyId === friend.friendshipId}
                  onClick={() => handleRemove(friend.friendshipId)}
                  aria-label={`Remove @${friend.user.username}`}
                  style={{ padding: '0.42rem 0.55rem' }}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Outgoing Pending Requests */}
      {outgoingRequests.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
          <p className="mono" style={{ fontSize: '0.72rem', color: '#737373' }}>
            SENT REQUESTS ({outgoingRequests.length})
          </p>
          {outgoingRequests.map((out) => (
            <div
              key={out.friendshipId}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '0.5rem 0.75rem',
                border: '1px solid #262626',
                borderRadius: '8px',
                fontSize: '0.8rem',
              }}
            >
              <span className="mono" style={{ color: '#A3A3A3' }}>
                @{out.user.username}
              </span>
              <button
                type="button"
                className="btn-secondary"
                disabled={busyId === out.friendshipId}
                onClick={() => handleRemove(out.friendshipId)}
                style={{ padding: '0.28rem 0.65rem', fontSize: '0.74rem' }}
              >
                Cancel
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default FriendsPanel;
