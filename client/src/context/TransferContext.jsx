import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import api from '../services/api.js';
import { getSocket } from '../services/socket.js';
import { useAuth } from './AuthContext.jsx';
import {
  deriveRoomAesKeyFromEcdh,
  exportEcdhPublicKeySpki,
  exportKeyToBase64Url,
  generateEcdhKeyPair,
  generateEncryptionKey,
  importEcdhPublicKeySpki,
  importKeyFromBase64Url,
} from '../utils/crypto.js';
import {
  attachReceiverStream,
  checkMobileStorageQuota,
  createPauseController,
  formatHandshakeTimeoutError,
  prepareDiskWriters,
  safeSendControl,
  sanitizeFileName,
  sendFilesOverChannel,
} from '../utils/fileChunker.js';
import { cleanupOrphanOpfsFiles } from '../utils/opfsClient.js';
import { PeerConnectionManager, fetchIceServersConfig } from '../utils/webrtc.js';

const TransferContext = createContext(null);
const TransferProgressContext = createContext(null);

const formatTimeStamp = () =>
  new Date().toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

export const TransferProvider = ({ children }) => {
  const { token, user } = useAuth();

  // Room-based Transfer Logs history
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Friends & presence state
  const [friends, setFriends] = useState([]);
  const [incomingRequests, setIncomingRequests] = useState([]);
  const [outgoingRequests, setOutgoingRequests] = useState([]);
  const [friendsLoading, setFriendsLoading] = useState(false);
  const [incomingInvite, setIncomingInvite] = useState(null);

  // Active room & current batch state
  const [sessionId, setSessionId] = useState(null);
  const [batchId, setBatchId] = useState(null);
  const [roomRole, setRoomRole] = useState(null); // 'sender' (host) | 'receiver' (guest)
  const [batchDirection, setBatchDirection] = useState(null); // 'outgoing' | 'incoming'
  const [connectionMode, setConnectionMode] = useState('QR_LINK');
  const [roomCode, setRoomCode] = useState('');
  const [roomCodeExpiresAt, setRoomCodeExpiresAt] = useState(null);
  const [safetyCode, setSafetyCode] = useState('');
  const [peerUsername, setPeerUsername] = useState('');
  const [roomHashFragment, setRoomHashFragment] = useState('');
  const [shareUrl, setShareUrl] = useState('');
  const [showQrModal, setShowQrModal] = useState(false);
  const [transfer, setTransfer] = useState(null);
  const [peerStatus, setPeerStatus] = useState('Waiting for peer…');
  const [stage, setStage] = useState('idle');
  const [status, setStatus] = useState('PENDING_ACCEPT');
  const [pausedBy, setPausedBy] = useState(null);
  const [connectionState, setConnectionState] = useState('');
  const [connectionRoute, setConnectionRoute] = useState('');
  const [relayConfigured, setRelayConfigured] = useState(false);
  const [hashingState, setHashingState] = useState(null);
  const [progress, setProgress] = useState(null);
  const [verificationResults, setVerificationResults] = useState([]);
  const [allVerified, setAllVerified] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [ackBusy, setAckBusy] = useState(false);
  const [acceptBusy, setAcceptBusy] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [incomingBatchPending, setIncomingBatchPending] = useState(false);
  const [hasDecryptionKey, setHasDecryptionKey] = useState(false);
  const [watchdogAlert, setWatchdogAlert] = useState('');
  const [roomClosedNotice, setRoomClosedNotice] = useState('');
  const [error, setError] = useState('');
  const [logs, setLogs] = useState([]);

  const peerManagerRef = useRef(null);
  const iceConfigRef = useRef(null);
  const dataChannelRef = useRef(null);
  const abortControllerRef = useRef(null);
  const receiverStreamRef = useRef(null);
  const incomingMessageHandlerRef = useRef(null);
  const pauseControllerRef = useRef(createPauseController());
  const aesKeyRef = useRef(null);
  const ecdhKeyPairRef = useRef(null);
  const localEcdhSpkiRef = useRef('');
  const needEcdhRef = useRef(false);
  const activePayloadRef = useRef(null);
  const senderActiveFileRef = useRef(null);
  const pendingIncomingRef = useRef(null);
  const activeBatchRef = useRef(null);
  const lastByteTimestampRef = useRef(0);
  const lastBytesValueRef = useRef(0);
  const sessionIdRef = useRef(null);
  const roomRoleRef = useRef(null);
  const isHostRef = useRef(false);
  const roomTokenRef = useRef('');
  const intentionallyLeftRef = useRef(null);
  const attemptIdRef = useRef(0);
  const stageRef = useRef('idle');
  const statusRef = useRef('PENDING_ACCEPT');
  const deletedRoomIdsRef = useRef(new Set());
  const runOutgoingStreamRef = useRef(null);
  const destroyPeerConnectionRef = useRef(null);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    roomRoleRef.current = roomRole;
  }, [roomRole]);

  useEffect(() => {
    stageRef.current = stage;
  }, [stage]);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const appendLog = useCallback((text, tone = 'info') => {
    setLogs((prev) => [
      ...prev.slice(-49),
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        time: formatTimeStamp(),
        text,
        tone,
      },
    ]);
  }, []);

  const fetchHistory = useCallback(async () => {
    if (!token) return;
    setHistoryLoading(true);
    try {
      const { data } = await api.get('/rooms/logs');
      const items = data.roomLogs || data.transfers || [];
      setHistory(items.filter((item) => !deletedRoomIdsRef.current.has(item.roomId)));
    } catch {
      // Non-fatal if history fetch fails
    } finally {
      setHistoryLoading(false);
    }
  }, [token]);

  const fetchFriends = useCallback(async () => {
    if (!token) return;
    setFriendsLoading(true);
    try {
      const { data } = await api.get('/friends');
      setFriends(data.friends || []);
      setIncomingRequests(data.incomingRequests || []);
      setOutgoingRequests(data.outgoingRequests || []);
    } catch {
      // Non-fatal
    } finally {
      setFriendsLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchHistory();
    fetchFriends();
  }, [fetchHistory, fetchFriends]);

  useEffect(() => {
    cleanupOrphanOpfsFiles();
  }, []);

  useEffect(() => {
    if (!token) {
      iceConfigRef.current = null;
      setRelayConfigured(false);
      return;
    }
    let active = true;
    fetchIceServersConfig()
      .then((cfg) => {
        if (!active || !cfg) return;
        iceConfigRef.current = cfg;
        setRelayConfigured(Boolean(cfg.relayConfigured));
        if (peerManagerRef.current) {
          peerManagerRef.current.updateIceServers(cfg.iceServers, cfg.relayConfigured);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [token]);

  // Global user-level Socket.IO listeners (Room Logs, Friends presence, Direct Invites)
  useEffect(() => {
    if (!token) return undefined;
    const socket = getSocket(token);

    const onRoomLogUpdated = ({ roomLog }) => {
      if (!roomLog?.roomId) return;
      if (deletedRoomIdsRef.current.has(roomLog.roomId)) return;
      setHistory((prev) => {
        const filtered = prev.filter((item) => item.roomId !== roomLog.roomId);
        return [roomLog, ...filtered]
          .sort((a, b) => new Date(b.lastActivityAt) - new Date(a.lastActivityAt))
          .slice(0, 30);
      });
    };

    const onRoomLogDeleted = ({ roomId, roomIds }) => {
      const removed = [roomId, ...(Array.isArray(roomIds) ? roomIds : [])].filter(Boolean);
      if (removed.length === 0) return;
      removed.forEach((id) => deletedRoomIdsRef.current.add(id));
      const removedSet = new Set(removed);
      setHistory((prev) => prev.filter((item) => !removedSet.has(item.roomId)));
    };

    const onFriendPresenceUpdated = ({ userId, isOnline }) => {
      setFriends((prev) => {
        const updated = prev.map((f) =>
          f.user?.id === userId ? { ...f, isOnline: Boolean(isOnline) } : f
        );
        return updated.sort((a, b) => Number(b.isOnline) - Number(a.isOnline));
      });
    };

    const onFriendsUpdated = () => {
      fetchFriends();
    };

    const onIncomingFriendInvite = (invite) => {
      if (!invite?.sessionId) return;
      setIncomingInvite(invite);
    };

    const onFriendInviteDeclined = async ({ sessionId: declinedSessId, by }) => {
      if (sessionIdRef.current !== declinedSessId) return;
      if (destroyPeerConnectionRef.current) {
        await destroyPeerConnectionRef.current();
      }
      setSessionId(null);
      setStage('idle');
      setRoomClosedNotice(`@${by?.username || 'Friend'} declined your direct connect invite.`);
      fetchHistory();
    };

    socket.on('room-log-updated', onRoomLogUpdated);
    socket.on('room-log-deleted', onRoomLogDeleted);
    socket.on('room-logs-cleared', onRoomLogDeleted);
    socket.on('friend-presence-updated', onFriendPresenceUpdated);
    socket.on('friends-updated', onFriendsUpdated);
    socket.on('incoming-friend-invite', onIncomingFriendInvite);
    socket.on('friend-invite-declined', onFriendInviteDeclined);

    return () => {
      socket.off('room-log-updated', onRoomLogUpdated);
      socket.off('room-log-deleted', onRoomLogDeleted);
      socket.off('room-logs-cleared', onRoomLogDeleted);
      socket.off('friend-presence-updated', onFriendPresenceUpdated);
      socket.off('friends-updated', onFriendsUpdated);
      socket.off('incoming-friend-invite', onIncomingFriendInvite);
      socket.off('friend-invite-declined', onFriendInviteDeclined);
    };
  }, [token, fetchFriends, fetchHistory]);

  // Attempt-bound connection diagnostic watchdog (20s) & active stream stall watchdog (15s, paused cleanly when PAUSED)
  useEffect(() => {
    if (stage !== 'connecting_tunnel' && stage !== 'streaming') {
      setWatchdogAlert('');
      return undefined;
    }

    if (status === 'PAUSED') {
      setWatchdogAlert('');
      return undefined;
    }

    const boundAttemptId = attemptIdRef.current;
    const startedAt = Date.now();
    if (stage === 'streaming') {
      lastByteTimestampRef.current = Date.now();
    }

    const interval = setInterval(() => {
      if (attemptIdRef.current !== boundAttemptId || statusRef.current === 'PAUSED') {
        clearInterval(interval);
        return;
      }

      const now = Date.now();
      const channelOpen = peerManagerRef.current?.isChannelOpen();

      if (stage === 'connecting_tunnel') {
        if (channelOpen) {
          setWatchdogAlert('');
          clearInterval(interval);
          return;
        }
        if (now - startedAt >= 30000) {
          const diag = formatHandshakeTimeoutError(
            peerManagerRef.current?.getHandshakeState()
          );
          setWatchdogAlert(diag);
        }
      } else if (stage === 'streaming') {
        if (lastByteTimestampRef.current > 0 && now - lastByteTimestampRef.current >= 15000) {
          setWatchdogAlert(
            'Transfer stall detected (15s): Zero packets advanced recently. Check peer network stability or cancel and retry.'
          );
        }
      }
    }, 2000);

    return () => clearInterval(interval);
  }, [stage, status, connectionState]);

  const stopActiveStreams = useCallback(async () => {
    attemptIdRef.current += 1;
    incomingMessageHandlerRef.current = null;
    senderActiveFileRef.current = null;
    pauseControllerRef.current.resume();
    setPausedBy(null);
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (receiverStreamRef.current) {
      await receiverStreamRef.current.abort().catch(() => {});
      receiverStreamRef.current = null;
    }
  }, []);

  const destroyPeerConnection = useCallback(async () => {
    await stopActiveStreams();
    dataChannelRef.current = null;
    ecdhKeyPairRef.current = null;
    localEcdhSpkiRef.current = '';
    needEcdhRef.current = false;
    if (peerManagerRef.current) {
      peerManagerRef.current.destroy();
      peerManagerRef.current = null;
    }
  }, [stopActiveStreams]);

  useEffect(() => {
    destroyPeerConnectionRef.current = destroyPeerConnection;
  }, [destroyPeerConnection]);

  useEffect(() => {
    if (!token) {
      destroyPeerConnection();
      activeBatchRef.current = null;
      isHostRef.current = false;
      roomTokenRef.current = '';
      deletedRoomIdsRef.current.clear();
      setSessionId(null);
      setBatchId(null);
      setRoomRole(null);
      setBatchDirection(null);
      setRoomCode('');
      setRoomCodeExpiresAt(null);
      setSafetyCode('');
      setPeerUsername('');
      setRoomHashFragment('');
      setStage('idle');
      setTransfer(null);
      setHistory([]);
      setFriends([]);
      setIncomingRequests([]);
      setOutgoingRequests([]);
      setIncomingInvite(null);
    }
  }, [token, destroyPeerConnection]);

  const handleRemotePause = useCallback(
    (who) => {
      if (pauseControllerRef.current.isPaused()) return;
      pauseControllerRef.current.pause();
      setStatus('PAUSED');
      setPausedBy({
        id: who?.id || null,
        username: who?.username || peerUsername || 'peer',
        isSelf: false,
      });
      setWatchdogAlert('');
      appendLog(`Paused by @${who?.username || peerUsername || 'peer'}`, 'info');
    },
    [peerUsername, appendLog]
  );

  const handleRemoteResume = useCallback(
    (who) => {
      if (!pauseControllerRef.current.isPaused()) return;
      pauseControllerRef.current.resume();
      setStatus('IN_PROGRESS');
      setPausedBy(null);
      lastByteTimestampRef.current = Date.now();
      appendLog(`Resumed by @${who?.username || peerUsername || 'peer'}`, 'accent');
    },
    [peerUsername, appendLog]
  );

  const ensureLocalEcdhAndEmit = useCallback(
    async (targetSessionId) => {
      if (!token || !targetSessionId) return;
      if (!ecdhKeyPairRef.current) {
        const pair = await generateEcdhKeyPair();
        const spki = await exportEcdhPublicKeySpki(pair.publicKey);
        ecdhKeyPairRef.current = pair;
        localEcdhSpkiRef.current = spki;
      }
      const socket = getSocket(token);
      socket.emit('ecdh-public-key', {
        sessionId: targetSessionId,
        publicKeySpki: localEcdhSpkiRef.current,
      });
    },
    [token]
  );

  const waitForEncryptionKey = async (timeoutMs = 5000) => {
    if (aesKeyRef.current) return aesKeyRef.current;
    const deadline = Date.now() + timeoutMs;
    while (!aesKeyRef.current && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return aesKeyRef.current;
  };

  const acknowledgeBatchReceipt = useCallback(
    async (targetBatchId, isVerified) => {
      const activeSessId = sessionIdRef.current;
      const batch = activeBatchRef.current;

      if (
        !activeSessId ||
        !targetBatchId ||
        !batch ||
        batch.role !== 'receiver' ||
        String(batch.senderId) === String(user?.id) ||
        batch.batchId !== targetBatchId
      ) {
        return;
      }

      setAckBusy(true);
      const socket = getSocket(token);
      const targetStatus = isVerified ? 'COMPLETED' : 'FAILED';
      let settled = false;

      const fallbackTimer = setTimeout(async () => {
        if (settled) return;
        try {
          const { data } = await api.patch(`/transfers/batch/${targetBatchId}/status`, {
            status: targetStatus,
          });
          setStatus(data.transfer?.status || targetStatus);
          setAcknowledged(true);
          appendLog('Receipt acknowledged via secure fallback', 'accent');
          fetchHistory();
        } catch (err) {
          setError(err.response?.data?.message || 'Failed to log receipt acknowledgment');
        } finally {
          setAckBusy(false);
        }
      }, 3000);

      socket.emit(
        'transfer-acknowledged',
        { sessionId: activeSessId, batchId: targetBatchId, verified: isVerified },
        async (ackRes) => {
          settled = true;
          clearTimeout(fallbackTimer);
          if (ackRes?.ok) {
            setStatus(ackRes.status || targetStatus);
            setAcknowledged(true);
            setAckBusy(false);
            appendLog('Receipt verified and acknowledged', 'accent');
            fetchHistory();
          } else {
            try {
              const { data } = await api.patch(`/transfers/batch/${targetBatchId}/status`, {
                status: targetStatus,
              });
              setStatus(data.transfer?.status || targetStatus);
              setAcknowledged(true);
              fetchHistory();
            } catch (err) {
              setError(
                err.response?.data?.message || ackRes?.message || 'Failed to acknowledge receipt'
              );
            } finally {
              setAckBusy(false);
            }
          }
        }
      );
    },
    [token, user?.id, appendLog, fetchHistory]
  );

  const armIncomingReceiverStream = useCallback(
    (targetBatchId, expectedFiles, preopenedWriters) => {
      if (!aesKeyRef.current || !expectedFiles || expectedFiles.length === 0) {
        return false;
      }

      const pauseCtrl = createPauseController();
      pauseControllerRef.current = pauseCtrl;
      setPausedBy(null);

      const controller = attachReceiverStream({
        attachDirectOnMessage: false,
        aesKey: aesKeyRef.current,
        batchId: targetBatchId,
        expectedFiles,
        preopenedWriters,
        pauseController: pauseCtrl,
        onRemotePause: (ctrl) => handleRemotePause(ctrl?.by),
        onRemoteResume: (ctrl) => handleRemoteResume(ctrl?.by),
        onProgress: (metrics) => {
          if (metrics.bytesTransferred > lastBytesValueRef.current) {
            lastBytesValueRef.current = metrics.bytesTransferred;
            lastByteTimestampRef.current = Date.now();
            setWatchdogAlert('');
          }
          if (stageRef.current !== 'streaming') {
            setStage('streaming');
          }
          setProgress(metrics);
        },
        onComplete: ({ batchId: doneBatchId, verificationResults: results, allVerified: verified }) => {
          receiverStreamRef.current = null;
          incomingMessageHandlerRef.current = null;
          pendingIncomingRef.current = null;
          setPausedBy(null);

          const totalBytes = expectedFiles.reduce((sum, f) => sum + f.fileSize, 0);
          setProgress((prev) => ({
            ...(prev || {}),
            batchId: doneBatchId,
            bytesTransferred: totalBytes,
            totalBytes,
          }));
          setVerificationResults(results);
          setAllVerified(verified);
          setStage('completed');
          setWatchdogAlert('');
          appendLog(
            verified
              ? 'All files received and integrity verified'
              : 'File integrity mismatch detected',
            verified ? 'accent' : 'error'
          );

          if (!verified) {
            setError('File integrity verification mismatch detected on received payload.');
            return;
          }

          const currentBatch = activeBatchRef.current;
          if (
            currentBatch &&
            currentBatch.role === 'receiver' &&
            String(currentBatch.senderId) !== String(user?.id) &&
            currentBatch.batchId === doneBatchId
          ) {
            acknowledgeBatchReceipt(doneBatchId, true);
          }
        },
        onCancel: (reason) => {
          receiverStreamRef.current = null;
          incomingMessageHandlerRef.current = null;
          pendingIncomingRef.current = null;
          setPausedBy(null);
          setStatus('CANCELLED');
          setStage('cancelled');
          setWatchdogAlert('');
          appendLog(reason || 'Transfer cancelled by peer', 'error');
        },
        onError: (err) => {
          receiverStreamRef.current = null;
          incomingMessageHandlerRef.current = null;
          pendingIncomingRef.current = null;
          setPausedBy(null);
          setError(err.message);
          setStatus('FAILED');
          setStage('failed');
          appendLog(`Stream error: ${err.message}`, 'error');
          if (sessionIdRef.current && token) {
            getSocket(token).emit('transfer-failed', {
              sessionId: sessionIdRef.current,
              batchId: targetBatchId,
              reason: err.message,
            });
          }
        },
      });

      receiverStreamRef.current = controller;
      incomingMessageHandlerRef.current = controller.handleMessage;
      return true;
    },
    [token, user?.id, appendLog, acknowledgeBatchReceipt, handleRemotePause, handleRemoteResume]
  );

  const ensurePeerManager = useCallback(
    (activeSessionId, isHostFlag) => {
      if (
        peerManagerRef.current &&
        peerManagerRef.current.sessionId === activeSessionId &&
        !peerManagerRef.current.destroyed
      ) {
        if (typeof isHostFlag === 'boolean') {
          peerManagerRef.current.isHost = isHostFlag;
        }
        return peerManagerRef.current;
      }

      if (peerManagerRef.current) {
        peerManagerRef.current.destroy();
        peerManagerRef.current = null;
      }

      const socket = getSocket(token);
      const manager = new PeerConnectionManager({
        socket,
        sessionId: activeSessionId,
        isHost: isHostFlag,
        iceServers: iceConfigRef.current?.iceServers || null,
        relayConfigured: Boolean(iceConfigRef.current?.relayConfigured),
        onDiagnostic: (message, level) => {
          appendLog(message, level);
        },
        onRouteDetected: (route) => {
          setConnectionRoute((prev) => {
            if (route && route !== prev) {
              appendLog(`Connection route: ${route}`, route === 'Relayed' ? 'info' : 'accent');
            }
            return route || prev;
          });
        },
        onStateChange: (state) => {
          setConnectionState(state);
          if (state === 'connected') {
            setWatchdogAlert('');
            setPeerStatus('Direct encrypted tunnel active');
          } else if (state === 'failed') {
            if (stageRef.current === 'connecting_tunnel' || stageRef.current === 'streaming' || stageRef.current === 'ready') {
              setWatchdogAlert(
                iceConfigRef.current?.relayConfigured
                  ? 'Connection lost on this network. Tap Retry Connection to reconnect.'
                  : 'This network blocks direct connections. Try switching both devices to the same Wi-Fi, or configure a relay server in deployment settings.'
              );
            }
          }
        },
        onChannelStateChange: (channelState, channel) => {
          if (channel) {
            dataChannelRef.current = channel;
          }
          if (channelState === 'open') {
            setWatchdogAlert('');
            setConnectionState('connected');
            setPeerStatus('Direct encrypted tunnel active');

            // If receiver still holds a live partial file after reconnect, request packet-level resume
            const resumeSnap = receiverStreamRef.current?.getResumeSnapshot?.();
            if (resumeSnap && resumeSnap.resumeFromPacket > 0) {
              safeSendControl(channel, {
                type: 'FILE_RESUME',
                ...resumeSnap,
              });
              setStage('streaming');
              setStatus('IN_PROGRESS');
              lastByteTimestampRef.current = Date.now();
              appendLog(`Reconnected — resuming from packet ${resumeSnap.resumeFromPacket}`, 'accent');
              return;
            }

            if (
              pendingIncomingRef.current &&
              incomingMessageHandlerRef.current &&
              stageRef.current === 'connecting_tunnel'
            ) {
              setStage('streaming');
              setStatus('IN_PROGRESS');
              lastByteTimestampRef.current = Date.now();
              lastBytesValueRef.current = 0;
              appendLog('Encrypted peer tunnel open — receiving packets', 'accent');
            }
          }
        },
        onDataChannel: (channel) => {
          dataChannelRef.current = channel;
          if (channel.readyState === 'open') {
            setWatchdogAlert('');
            setConnectionState('connected');
            setPeerStatus('Direct encrypted tunnel active');

            const resumeSnap = receiverStreamRef.current?.getResumeSnapshot?.();
            if (resumeSnap && resumeSnap.resumeFromPacket > 0) {
              safeSendControl(channel, {
                type: 'FILE_RESUME',
                ...resumeSnap,
              });
              setStage('streaming');
              setStatus('IN_PROGRESS');
              lastByteTimestampRef.current = Date.now();
              appendLog(`Reconnected — resuming from packet ${resumeSnap.resumeFromPacket}`, 'accent');
              return;
            }

            if (
              pendingIncomingRef.current &&
              incomingMessageHandlerRef.current &&
              stageRef.current === 'connecting_tunnel'
            ) {
              setStage('streaming');
              setStatus('IN_PROGRESS');
              lastByteTimestampRef.current = Date.now();
              lastBytesValueRef.current = 0;
              appendLog('Encrypted peer tunnel open — receiving packets', 'accent');
            }
          }
        },
        onMessage: (rawData) => {
          if (typeof rawData === 'string') {
            try {
              const ctrl = JSON.parse(rawData);
              if (ctrl?.type === 'FILE_RESUME') {
                const payload = activePayloadRef.current;
                const activeMeta = senderActiveFileRef.current;
                if (
                  payload &&
                  activeMeta &&
                  ctrl.fileId === activeMeta.fileId &&
                  ctrl.batchId === payload.batchId &&
                  Number(ctrl.resumeFromPacket) > 0
                ) {
                  appendLog(`Resuming stream at packet ${ctrl.resumeFromPacket}`, 'accent');
                  if (runOutgoingStreamRef.current) {
                    runOutgoingStreamRef.current(payload, {
                      fileId: activeMeta.fileId,
                      fileIndex: activeMeta.fileIndex,
                      chunkSize: activeMeta.chunkSize,
                      ivBase: activeMeta.ivBase,
                      resumeFromPacket: Number(ctrl.resumeFromPacket),
                      resumeFromBytes: Number(ctrl.resumeFromBytes || 0),
                    });
                  }
                }
                return;
              }
              if (ctrl?.type === 'TRANSFER_PAUSE') {
                handleRemotePause(ctrl.by);
                return;
              }
              if (ctrl?.type === 'TRANSFER_RESUME') {
                handleRemoteResume(ctrl.by);
                return;
              }
            } catch {
              // Fall through to active receiver stream handler
            }
          }
          if (incomingMessageHandlerRef.current) {
            incomingMessageHandlerRef.current(rawData);
          }
        },
        onError: (err) => {
          appendLog(err?.message || 'Peer connection error', 'error');
          if (stageRef.current === 'connecting_tunnel' || stageRef.current === 'streaming') {
            setError(err?.message || 'Peer connection error');
            setStatus('FAILED');
            setStage('failed');
            socket.emit('transfer-failed', {
              sessionId: activeSessionId,
              batchId: activeBatchRef.current?.batchId,
              reason: err?.message || 'Peer connection error',
            });
          }
        },
      });

      peerManagerRef.current = manager;
      dataChannelRef.current = manager.getLiveChannel();
      return manager;
    },
    [token, appendLog, handleRemotePause, handleRemoteResume]
  );

  const runOutgoingStream = useCallback(
    async (payload, resumeState = null) => {
      const activeSessId = sessionIdRef.current;
      if (!activeSessId || !token) return;

      const socket = getSocket(token);
      if (!resumeState) {
        await stopActiveStreams();
      } else {
        attemptIdRef.current += 1;
        if (abortControllerRef.current) {
          abortControllerRef.current.abort();
          abortControllerRef.current = null;
        }
      }

      attemptIdRef.current += 1;
      const currentAttemptId = attemptIdRef.current;

      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      const pauseCtrl = createPauseController();
      pauseControllerRef.current = pauseCtrl;
      setPausedBy(null);

      const resolvedKey = payload.aesKey || (await waitForEncryptionKey(5000));
      if (!resolvedKey) {
        setError('Room security key exchange timed out. Please retry.');
        setStatus('FAILED');
        setStage('failed');
        return;
      }

      const totalBytes = payload.fileEntries.reduce((sum, entry) => sum + entry.file.size, 0);
      const manager = ensurePeerManager(activeSessId, isHostRef.current);

      setStage('connecting_tunnel');
      setStatus('IN_PROGRESS');
      setWatchdogAlert('');
      if (!manager.isChannelOpen()) {
        setPeerStatus('Waiting for peer connection to restore…');
      }

      try {
        if (!manager.isChannelOpen()) {
          if (isHostRef.current) {
            const pcState = manager.pc?.connectionState;
            if (
              !manager.dataChannel ||
              manager.isConnectionBroken() ||
              pcState === 'new' ||
              pcState === 'disconnected'
            ) {
              manager.initiateOffer({ iceRestart: pcState === 'disconnected' }).catch(() => {});
            }
          } else {
            const pcState = manager.pc?.connectionState;
            if (
              !manager.dataChannel ||
              manager.isConnectionBroken() ||
              pcState === 'new' ||
              pcState === 'disconnected'
            ) {
              manager.requestRenegotiation({ iceRestart: pcState === 'disconnected' });
            }
          }
        }

        const result = await sendFilesOverChannel({
          getChannel: () => peerManagerRef.current?.getLiveChannel() || dataChannelRef.current,
          getPeerConnection: () => peerManagerRef.current?.pc,
          getPeerMaxMessageSize: () => peerManagerRef.current?.peerMaxMessageSize || null,
          batchId: payload.batchId,
          fileEntries: payload.fileEntries,
          aesKey: resolvedKey,
          pauseController: pauseCtrl,
          resumeState,
          onFileStarted: (meta) => {
            senderActiveFileRef.current = {
              batchId: payload.batchId,
              ...meta,
            };
          },
          signal: abortController.signal,
          getHandshakeState: () => peerManagerRef.current?.getHandshakeState(),
          onRetryIceRestart: () => {
            if (attemptIdRef.current !== currentAttemptId || abortController.signal.aborted) {
              return;
            }
            appendLog('Connection taking longer than expected — retrying handshake', 'info');
            if (isHostRef.current) {
              peerManagerRef.current?.initiateOffer({ iceRestart: true }).catch(() => {});
            } else {
              peerManagerRef.current?.requestRenegotiation({ iceRestart: true });
            }
          },
          onChannelOpen: (openChannel) => {
            if (attemptIdRef.current !== currentAttemptId || abortController.signal.aborted) {
              return;
            }
            if (!openChannel || openChannel.readyState !== 'open') {
              return;
            }
            dataChannelRef.current = openChannel;
            setStage('streaming');
            setStatus('IN_PROGRESS');
            setWatchdogAlert('');
            lastByteTimestampRef.current = Date.now();
            lastBytesValueRef.current = 0;
            appendLog('Encrypted peer tunnel open — streaming packets', 'accent');
          },
          onProgress: (metrics) => {
            if (attemptIdRef.current !== currentAttemptId) return;
            if (metrics.bytesTransferred > lastBytesValueRef.current) {
              lastBytesValueRef.current = metrics.bytesTransferred;
              lastByteTimestampRef.current = Date.now();
              setWatchdogAlert('');
            }
            setProgress(metrics);
          },
        });

        if (result?.aborted && result?.reason && attemptIdRef.current === currentAttemptId && !abortController.signal.aborted) {
          appendLog(`Transfer interrupted: ${result.reason}`, 'error');
        } else if (!result?.aborted && !abortController.signal.aborted && attemptIdRef.current === currentAttemptId) {
          senderActiveFileRef.current = null;
          setPausedBy(null);
          setProgress((prev) => ({
            ...(prev || {}),
            batchId: payload.batchId,
            bytesTransferred: totalBytes,
            totalBytes,
          }));
          setStage('completed');
          setPeerStatus('Stream complete — awaiting peer receipt ACK');
          appendLog('All packets transmitted — awaiting peer receipt ACK', 'info');
        }
      } catch (err) {
        if (!abortController.signal.aborted && err?.name !== 'AbortError' && attemptIdRef.current === currentAttemptId) {
          setPausedBy(null);
          setError(err.message);
          setStatus('FAILED');
          setStage('failed');
          setWatchdogAlert('');
          appendLog(`Transmission failed: ${err.message}`, 'error');
          socket.emit('transfer-failed', {
            sessionId: activeSessId,
            batchId: payload.batchId,
            reason: err.message,
          });
        }
      }
    },
    [token, stopActiveStreams, ensurePeerManager, appendLog]
  );

  // Room-scoped Socket.IO listeners
  useEffect(() => {
    runOutgoingStreamRef.current = runOutgoingStream;
  }, [runOutgoingStream]);

  useEffect(() => {
    if (!sessionId || !token) return undefined;
    const socket = getSocket(token);

    const onSocketConnect = () => {
      if (!sessionIdRef.current) return;
      socket.emit('join-room', {
        sessionId: sessionIdRef.current,
        role: isHostRef.current ? 'sender' : 'receiver',
        roomAccessToken: roomTokenRef.current || undefined,
      });
    };

    const onPeerJoined = ({ peer, peerUsername: joinedName, initiator, connectionMode: modeFromServer }) => {
      const name = joinedName || peer?.username || 'peer';
      const amHost = typeof initiator === 'boolean' ? initiator : isHostRef.current;
      isHostRef.current = amHost;

      if (modeFromServer) {
        setConnectionMode(modeFromServer);
      }

      setPeerUsername(name);
      setPeerStatus(`Connected with @${name}`);
      appendLog(`Peer @${name} joined locked room`, 'accent');
      const hasActiveBatch = Boolean(
        activeBatchRef.current?.files?.length > 0 || activePayloadRef.current
      );
      if (!hasActiveBatch) {
        setStatus('READY');
      }
      setStage((prev) => {
        if (prev === 'waiting_peer') {
          return hasActiveBatch ? 'awaiting_approval' : 'ready';
        }
        return prev;
      });

      // Perform ephemeral ECDH key exchange when connected via Room Code or Direct Friend
      if (modeFromServer === 'ROOM_CODE' || modeFromServer === 'FRIEND_DIRECT' || needEcdhRef.current) {
        needEcdhRef.current = true;
        ensureLocalEcdhAndEmit(sessionId).catch((err) => {
          appendLog(`Key setup notice: ${err?.message || 'failed'}`, 'error');
        });
      }

      const manager = ensurePeerManager(sessionId, isHostRef.current);
      if (isHostRef.current && !manager.isChannelOpen() && !manager.makingOffer) {
        manager.initiateOffer().catch((err) => {
          appendLog(`Handshake offer error: ${err?.message || 'failed'}`, 'error');
        });
      }
    };

    const onEcdhPublicKey = async ({ sessionId: keySessId, publicKeySpki }) => {
      if (keySessId !== sessionId || !publicKeySpki) return;
      try {
        if (!ecdhKeyPairRef.current) {
          await ensureLocalEcdhAndEmit(sessionId);
        }
        const peerPublicKey = await importEcdhPublicKeySpki(publicKeySpki);
        const { aesKey, verificationCode } = await deriveRoomAesKeyFromEcdh({
          privateKey: ecdhKeyPairRef.current.privateKey,
          peerPublicKey,
          localSpkiBase64: localEcdhSpkiRef.current,
          peerSpkiBase64: publicKeySpki,
          sessionId,
        });

        aesKeyRef.current = aesKey;
        if (activePayloadRef.current) {
          activePayloadRef.current.aesKey = aesKey;
        }
        setHasDecryptionKey(true);
        setSafetyCode(verificationCode);
        appendLog(`Session key verified · Safety code: ${verificationCode}`, 'accent');
      } catch (err) {
        appendLog(`Session key derivation error: ${err?.message || 'failed'}`, 'error');
      }
    };

    const onRenegotiateRequest = ({ sessionId: reqSessId, iceRestart }) => {
      if (reqSessId !== sessionId || !isHostRef.current) return;
      const manager = ensurePeerManager(sessionId, true);
      if (!manager.isChannelOpen()) {
        manager.initiateOffer({ iceRestart: Boolean(iceRestart) }).catch((err) => {
          appendLog(`Handshake refresh error: ${err?.message || 'failed'}`, 'error');
        });
      }
    };

    const onTransferAccepted = async ({ batchId: acceptedBatchId, receiver, receiverUsername }) => {
      const payload = activePayloadRef.current;
      const batch = activeBatchRef.current;

      if (!payload || !batch || batch.role !== 'sender') return;
      if (acceptedBatchId && payload.batchId && acceptedBatchId !== payload.batchId) return;

      const peerName = receiverUsername || receiver?.username || 'peer';
      setPeerUsername(peerName);
      setPeerStatus(
        peerManagerRef.current?.isChannelOpen()
          ? `@${peerName} accepted batch`
          : 'Waiting for peer connection to restore…'
      );
      setStatus('IN_PROGRESS');
      setStage('connecting_tunnel');
      setShowQrModal(false);
      setWatchdogAlert('');
      appendLog(
        peerManagerRef.current?.isChannelOpen()
          ? `@${peerName} accepted batch — starting stream`
          : `@${peerName} accepted batch — waiting for peer connection to restore…`,
        'accent'
      );

      await runOutgoingStream(payload);
    };

    const onTransferPaused = ({ batchId: pBatchId, pausedBy: remoteBy }) => {
      const currentBatch = activeBatchRef.current;
      if (pBatchId && currentBatch?.batchId && pBatchId !== currentBatch.batchId) return;
      handleRemotePause(remoteBy);
    };

    const onTransferResumed = ({ batchId: rBatchId, resumedBy: remoteBy }) => {
      const currentBatch = activeBatchRef.current;
      if (rBatchId && currentBatch?.batchId && rBatchId !== currentBatch.batchId) return;
      handleRemoteResume(remoteBy);
    };

    const onTransferRejected = ({ reason }) => {
      setPausedBy(null);
      setPeerStatus(reason || 'Declined by receiver');
      setStatus('REJECTED');
      setStage('declined');
      setShowQrModal(false);
      setIncomingBatchPending(false);
      appendLog(reason || 'Transfer declined by receiver', 'error');
      fetchHistory();
    };

    const onTransferCancelled = async ({ reason }) => {
      await stopActiveStreams();
      pendingIncomingRef.current = null;
      setStatus('CANCELLED');
      setStage('cancelled');
      setIncomingBatchPending(false);
      setWatchdogAlert('');
      setPeerStatus('Room open — ready for new batch');
      appendLog(reason || 'Transfer cancelled — room stays active', 'error');
      fetchHistory();
    };

    const onNewBatchOffer = async ({
      batchId: incomingBatchId,
      senderId,
      senderUsername,
      files,
      totalSize,
      from,
    }) => {
      await stopActiveStreams();
      pendingIncomingRef.current = null;

      const fromUser = senderUsername || from?.username || 'peer';
      const fromId = senderId || from?.id;

      activeBatchRef.current = {
        batchId: incomingBatchId,
        role: 'receiver',
        senderId: fromId,
        senderUsername: fromUser,
        receiverId: user?.id,
        receiverUsername: user?.username,
        files,
        totalBytes: totalSize,
      };

      setError('');
      setWatchdogAlert('');
      setBatchId(incomingBatchId);
      setProgress(null);
      setVerificationResults([]);
      setAllVerified(false);
      setAcknowledged(false);
      setBatchDirection('incoming');
      setIncomingBatchPending(true);
      setPeerUsername(fromUser);
      setStatus('PENDING_ACCEPT');
      setStage('awaiting_approval');
      setTransfer((prev) => ({
        ...(prev || {}),
        sessionId,
        batchId: incomingBatchId,
        sender: { _id: fromId, username: fromUser },
        files,
        totalSize,
        status: 'PENDING_ACCEPT',
        isLocked: true,
      }));
      appendLog(`@${fromUser} offered ${files.length} file(s) in this room`, 'accent');
    };

    const onTransferAcknowledged = ({ batchId: ackBatchId, status: ackStatus, by, receiverUsername }) => {
      const currentBatch = activeBatchRef.current;
      if (ackBatchId && currentBatch?.batchId && ackBatchId !== currentBatch.batchId) {
        return;
      }
      const peerName = receiverUsername || by?.username || 'peer';
      setStatus(ackStatus);
      setAcknowledged(true);
      setAckBusy(false);
      setPausedBy(null);
      setStage('completed');
      setPeerStatus(`Verified by @${peerName}`);
      appendLog(`Receipt acknowledged by @${peerName}`, 'accent');
      fetchHistory();
    };

    const onTransferFailed = async ({ reason }) => {
      await stopActiveStreams();
      pendingIncomingRef.current = null;
      setError(reason || 'Transfer failed');
      setStatus('FAILED');
      setStage('failed');
      setWatchdogAlert('');
      appendLog(reason || 'Transfer failed', 'error');
      fetchHistory();
    };

    const onSignalError = ({ event, reason }) => {
      const msg = reason ? `Signaling notice (${event}): ${reason}` : `Signaling notice (${event})`;
      appendLog(msg, 'error');
    };

    const onRoomError = ({ message }) => {
      setError(message);
      appendLog(message, 'error');
    };

    const onPeerDisconnected = ({ user: peerUser }) => {
      appendLog(`Peer @${peerUser?.username || 'peer'} disconnected`, 'error');
      setPeerStatus('Peer disconnected');
    };

    const onRoomClosed = async ({ reason }) => {
      intentionallyLeftRef.current = sessionId;
      await destroyPeerConnection();
      activePayloadRef.current = null;
      pendingIncomingRef.current = null;
      activeBatchRef.current = null;
      aesKeyRef.current = null;
      isHostRef.current = false;
      roomTokenRef.current = '';
      setSessionId(null);
      setBatchId(null);
      setRoomRole(null);
      setBatchDirection(null);
      setRoomCode('');
      setRoomCodeExpiresAt(null);
      setSafetyCode('');
      setPeerUsername('');
      setRoomHashFragment('');
      setShareUrl('');
      setShowQrModal(false);
      setTransfer(null);
      setStage('idle');
      setProgress(null);
      setConnectionState('');
      setIncomingBatchPending(false);
      setWatchdogAlert('');
      setRoomClosedNotice(reason || 'Peer closed the room');
      fetchHistory();
    };

    socket.on('connect', onSocketConnect);
    socket.on('peer-joined', onPeerJoined);
    socket.on('ecdh-public-key', onEcdhPublicKey);
    socket.on('renegotiate-request', onRenegotiateRequest);
    socket.on('transfer-accepted', onTransferAccepted);
    socket.on('transfer-paused', onTransferPaused);
    socket.on('transfer-resumed', onTransferResumed);
    socket.on('transfer-rejected', onTransferRejected);
    socket.on('transfer-cancelled', onTransferCancelled);
    socket.on('new-batch-offer', onNewBatchOffer);
    socket.on('transfer-acknowledged', onTransferAcknowledged);
    socket.on('transfer-failed', onTransferFailed);
    socket.on('signal-error', onSignalError);
    socket.on('room-error', onRoomError);
    socket.on('peer-disconnected', onPeerDisconnected);
    socket.on('room-closed', onRoomClosed);

    return () => {
      socket.off('connect', onSocketConnect);
      socket.off('peer-joined', onPeerJoined);
      socket.off('ecdh-public-key', onEcdhPublicKey);
      socket.off('renegotiate-request', onRenegotiateRequest);
      socket.off('transfer-accepted', onTransferAccepted);
      socket.off('transfer-paused', onTransferPaused);
      socket.off('transfer-resumed', onTransferResumed);
      socket.off('transfer-rejected', onTransferRejected);
      socket.off('transfer-cancelled', onTransferCancelled);
      socket.off('new-batch-offer', onNewBatchOffer);
      socket.off('transfer-acknowledged', onTransferAcknowledged);
      socket.off('transfer-failed', onTransferFailed);
      socket.off('signal-error', onSignalError);
      socket.off('room-error', onRoomError);
      socket.off('peer-disconnected', onPeerDisconnected);
      socket.off('room-closed', onRoomClosed);
    };
  }, [
    sessionId,
    token,
    user?.id,
    user?.username,
    ensurePeerManager,
    ensureLocalEcdhAndEmit,
    runOutgoingStream,
    stopActiveStreams,
    destroyPeerConnection,
    handleRemotePause,
    handleRemoteResume,
    fetchHistory,
    appendLog,
  ]);

  // Single-pass on-the-fly integrity hashing happens inside the worker during live streaming
  const prepareFileEntries = async (files) => {
    const fileEntries = [];
    const metadataPayload = [];

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const safeName = sanitizeFileName(file.name);
      fileEntries.push({ file });
      metadataPayload.push({
        fileName: safeName,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
      });
    }

    setHashingState(null);
    return { fileEntries, metadataPayload };
  };

  const deleteRoomLog = async (targetRoomId) => {
    if (!targetRoomId) return { ok: false };
    let previousSnapshot = [];
    deletedRoomIdsRef.current.add(targetRoomId);
    setHistory((prev) => {
      previousSnapshot = prev;
      return prev.filter((item) => item.roomId !== targetRoomId);
    });

    try {
      await api.delete(`/transfers/${targetRoomId}`);
      return { ok: true };
    } catch (err) {
      deletedRoomIdsRef.current.delete(targetRoomId);
      setHistory(previousSnapshot);
      const msg = err.response?.data?.message || 'Failed to delete room log';
      return { ok: false, message: msg };
    }
  };

  const clearAllRoomLogs = async () => {
    let previousSnapshot = [];
    const addedIds = [];
    setHistory((prev) => {
      previousSnapshot = prev;
      prev.forEach((item) => {
        if (item?.roomId && !deletedRoomIdsRef.current.has(item.roomId)) {
          deletedRoomIdsRef.current.add(item.roomId);
          addedIds.push(item.roomId);
        }
      });
      return [];
    });

    try {
      await api.delete('/transfers/clear');
      return { ok: true };
    } catch (err) {
      addedIds.forEach((id) => deletedRoomIdsRef.current.delete(id));
      setHistory(previousSnapshot);
      const msg = err.response?.data?.message || 'Failed to clear transfer logs';
      return { ok: false, message: msg };
    }
  };

  const createRoomSession = async (files) => {
    if (!files || files.length === 0) return null;

    intentionallyLeftRef.current = null;
    setRoomClosedNotice('');
    setError('');
    setWatchdogAlert('');
    await destroyPeerConnection();
    setAcknowledged(false);
    setVerificationResults([]);
    setAllVerified(false);
    setProgress(null);
    setConnectionState('');
    setConnectionRoute('');
    setSafetyCode('');
    setPeerUsername('');
    setLogs([]);

    try {
      const { fileEntries, metadataPayload } = await prepareFileEntries(files);

      const aesKey = await generateEncryptionKey();
      const exportedKey = await exportKeyToBase64Url(aesKey);
      aesKeyRef.current = aesKey;
      setHasDecryptionKey(true);

      const { data } = await api.post('/transfers', { files: metadataPayload });
      const createdSessionId = data.transfer.sessionId;
      const createdBatchId = data.transfer.batchId;
      const roomAccessToken = data.roomAccessToken;

      isHostRef.current = true;
      roomTokenRef.current = roomAccessToken || '';

      activeBatchRef.current = {
        batchId: createdBatchId,
        role: 'sender',
        senderId: user?.id,
        senderUsername: user?.username,
        receiverId: null,
        receiverUsername: null,
        files: data.transfer.files,
        totalBytes: data.transfer.totalSize,
      };

      activePayloadRef.current = {
        batchId: createdBatchId,
        fileEntries,
        aesKey,
      };

      const cfg = await fetchIceServersConfig();
      iceConfigRef.current = cfg;
      setRelayConfigured(Boolean(cfg.relayConfigured));

      ensurePeerManager(createdSessionId, true);
      const socket = getSocket(token);
      socket.emit('join-room', { sessionId: createdSessionId, role: 'sender' });

      const generatedUrl = `${window.location.origin}/receive/${createdSessionId}#key=${exportedKey}&token=${roomAccessToken}`;
      setSessionId(createdSessionId);
      setBatchId(createdBatchId);
      setRoomRole('sender');
      setBatchDirection('outgoing');
      setConnectionMode('QR_LINK');
      setRoomCode(data.roomCode || '');
      setRoomCodeExpiresAt(data.roomCodeExpiresAt || null);
      setTransfer(data.transfer);
      setShareUrl(generatedUrl);
      setStatus('PENDING_ACCEPT');
      setStage('waiting_peer');
      setPeerStatus('Waiting for peer to join…');
      setShowQrModal(true);
      appendLog('Created locked room, encrypted link, and short room code', 'accent');
      fetchHistory();
      return createdSessionId;
    } catch (err) {
      setHashingState(null);
      setError(err.response?.data?.message || err.message || 'Failed to prepare transfer session');
      return null;
    }
  };

  const joinRoomAsReceiver = useCallback(
    async (targetSessionId, keyFromHash, tokenFromHash, options = {}) => {
      if (!targetSessionId || !token) return;

      if (intentionallyLeftRef.current === targetSessionId) {
        return;
      }
      if (sessionIdRef.current === targetSessionId && roomRoleRef.current === 'receiver') {
        return;
      }

      const useEcdh = Boolean(options.useEcdh || !keyFromHash);

      setRoomClosedNotice('');
      setError('');
      setWatchdogAlert('');
      setLoadingSession(true);
      setHasDecryptionKey(Boolean(keyFromHash || useEcdh));

      try {
        await destroyPeerConnection();
        setLogs([]);
        setSafetyCode('');

        if (keyFromHash) {
          aesKeyRef.current = await importKeyFromBase64Url(keyFromHash);
        } else {
          aesKeyRef.current = null;
          needEcdhRef.current = true;
        }

        const { data } = await api.get(`/transfers/${targetSessionId}`, {
          headers: tokenFromHash ? { 'X-Room-Token': tokenFromHash } : {},
        });

        const roomMeta = data.room || data.transfer || {};
        const hostUsername = roomMeta.host?.username || data.transfer?.sender?.username || 'peer';
        const mode = options.connectionMode || roomMeta.connectionMode || 'QR_LINK';

        isHostRef.current = false;
        roomTokenRef.current = tokenFromHash || '';

        if (data.transfer) {
          const targetBatchId = data.transfer.batchId;
          activeBatchRef.current = {
            batchId: targetBatchId,
            role: 'receiver',
            senderId: data.transfer.sender?._id || data.transfer.sender,
            senderUsername: data.transfer.sender?.username || hostUsername,
            receiverId: user?.id,
            receiverUsername: user?.username,
            files: data.transfer.files,
            totalBytes: data.transfer.totalSize,
          };
          setBatchId(targetBatchId);
          setBatchDirection('incoming');
          setTransfer(data.transfer);
          setStatus(data.transfer.status);
        } else {
          activeBatchRef.current = null;
          setBatchId(null);
          setBatchDirection(null);
          setTransfer(null);
          setStatus('READY');
        }

        const cfg = await fetchIceServersConfig();
        iceConfigRef.current = cfg;
        setRelayConfigured(Boolean(cfg.relayConfigured));

        ensurePeerManager(targetSessionId, false);

        const socket = getSocket(token);
        socket.emit(
          'join-room',
          {
            sessionId: targetSessionId,
            role: 'receiver',
            roomAccessToken: tokenFromHash,
          },
          (ackRes) => {
            if (ackRes && !ackRes.ok) {
              setError(ackRes.message || '403 Unauthorized Room Access');
              setStage('failed');
            }
          }
        );

        setSessionId(targetSessionId);
        setRoomRole('receiver');
        setConnectionMode(mode);
        setRoomCode('');
        setRoomCodeExpiresAt(null);
        setPeerUsername(hostUsername);
        setRoomHashFragment(
          keyFromHash && tokenFromHash ? `#key=${keyFromHash}&token=${tokenFromHash}` : ''
        );
        setShareUrl('');
        setVerificationResults([]);
        setAllVerified(false);
        setProgress(null);

        if (!data.transfer) {
          setAcknowledged(false);
          setStatus('READY');
          setStage('ready');
          setIncomingBatchPending(false);
          setPeerStatus(`Connected with @${hostUsername}`);
          appendLog(`Joined direct room with @${hostUsername}`, 'accent');
        } else if (data.transfer.status === 'REJECTED') {
          setStage('declined');
          setIncomingBatchPending(false);
        } else if (data.transfer.status === 'COMPLETED') {
          setAcknowledged(true);
          setStage('completed');
          setIncomingBatchPending(false);
        } else {
          setAcknowledged(false);
          setStage('awaiting_approval');
          setIncomingBatchPending(true);
          setPeerStatus(`Connected with @${hostUsername}`);
          appendLog(`You joined room hosted by @${hostUsername}`, 'accent');
        }
      } catch (err) {
        setError(err.response?.data?.message || 'Unable to access transfer session');
        setStage('failed');
      } finally {
        setLoadingSession(false);
      }
    },
    [token, user?.id, user?.username, destroyPeerConnection, ensurePeerManager, appendLog]
  );

  const joinRoomByShortCode = async (rawCode) => {
    setError('');
    const { data } = await api.post('/rooms/join-by-code', { code: rawCode });
    await joinRoomAsReceiver(data.sessionId, null, data.roomAccessToken, {
      useEcdh: true,
      connectionMode: 'ROOM_CODE',
    });
    return data.sessionId;
  };

  const connectWithOnlineFriend = async (friendId) => {
    intentionallyLeftRef.current = null;
    setRoomClosedNotice('');
    setError('');
    setWatchdogAlert('');
    await destroyPeerConnection();
    setAcknowledged(false);
    setVerificationResults([]);
    setAllVerified(false);
    setProgress(null);
    setConnectionState('');
    setConnectionRoute('');
    setSafetyCode('');
    setLogs([]);

    const { data } = await api.post('/rooms/direct-invite', { friendId });
    const createdSessionId = data.sessionId;

    isHostRef.current = true;
    needEcdhRef.current = true;
    roomTokenRef.current = '';
    aesKeyRef.current = null;
    activeBatchRef.current = null;
    activePayloadRef.current = null;

    const cfg = await fetchIceServersConfig();
    iceConfigRef.current = cfg;
    setRelayConfigured(Boolean(cfg.relayConfigured));

    ensurePeerManager(createdSessionId, true);
    getSocket(token).emit('join-room', { sessionId: createdSessionId, role: 'sender' });

    setSessionId(createdSessionId);
    setBatchId(null);
    setRoomRole('sender');
    setBatchDirection(null);
    setConnectionMode('FRIEND_DIRECT');
    setRoomCode('');
    setRoomCodeExpiresAt(null);
    setShareUrl('');
    setShowQrModal(false);
    setHasDecryptionKey(true);
    setTransfer(null);
    setPeerUsername(data.friend?.username || '');
    setStatus('READY');
    setStage('waiting_peer');
    setPeerStatus(`Inviting @${data.friend?.username || 'friend'}…`);
    appendLog(`Sent direct room invite to @${data.friend?.username || 'friend'}`, 'accent');
    fetchHistory();
    return createdSessionId;
  };

  const respondToFriendInvite = async (inviteSessionId, action) => {
    const { data } = await api.post(`/rooms/direct-invite/${inviteSessionId}/respond`, { action });
    setIncomingInvite(null);
    if (action === 'ACCEPT' && data.sessionId) {
      intentionallyLeftRef.current = null;
      await joinRoomAsReceiver(data.sessionId, null, data.roomAccessToken, {
        useEcdh: true,
        connectionMode: 'FRIEND_DIRECT',
      });
      return data.sessionId;
    }
    return null;
  };

  const acceptIncomingTransfer = async () => {
    if (!transfer || !sessionId) return;

    const currentBatchId = transfer.batchId || activeBatchRef.current?.batchId || batchId;
    setError('');
    setAcceptBusy(true);

    try {
      // Check key synchronously first so showSaveFilePicker keeps transient user click activation!
      if (!aesKeyRef.current) {
        setAcceptBusy(false);
        setError('Waiting for end-to-end encryption key exchange. Try accepting again in a moment.');
        return;
      }

      let preopenedWriters = new Map();
      try {
        preopenedWriters = await prepareDiskWriters(transfer.files);
      } catch (pickerErr) {
        if (pickerErr.name === 'AbortError') {
          setAcceptBusy(false);
          setError('Save location selection was cancelled. Click Accept Transfer to choose a destination.');
          return;
        }
        preopenedWriters = new Map();
      }

      if (preopenedWriters.size === 0 && transfer.totalSize > 0) {
        const quota = await checkMobileStorageQuota(transfer.totalSize);
        if (!quota.ok) {
          setAcceptBusy(false);
          setError('Not enough free browser storage space to receive this file safely. Free space and retry.');
          return;
        }
      }

      await stopActiveStreams();
      attemptIdRef.current += 1;

      setProgress(null);
      setVerificationResults([]);
      setAllVerified(false);
      setAcknowledged(false);
      setIncomingBatchPending(false);
      setWatchdogAlert('');
      setStatus('IN_PROGRESS');

      pendingIncomingRef.current = {
        batchId: currentBatchId,
        expectedFiles: transfer.files,
        preopenedWriters,
      };

      armIncomingReceiverStream(currentBatchId, transfer.files, preopenedWriters);

      const manager = ensurePeerManager(sessionId, isHostRef.current);
      dataChannelRef.current = manager.getLiveChannel();

      if (manager.isChannelOpen()) {
        setStage('streaming');
        lastByteTimestampRef.current = Date.now();
        lastBytesValueRef.current = 0;
        appendLog('Encrypted peer tunnel open — receiving packets', 'accent');
      } else {
        setStage('connecting_tunnel');
        setPeerStatus('Waiting for peer connection to restore…');
        appendLog('You accepted batch — waiting for peer connection to restore…', 'accent');
        const pcState = manager.pc?.connectionState;
        if (!isHostRef.current && (!manager.dataChannel || manager.isConnectionBroken() || pcState === 'new' || pcState === 'disconnected')) {
          manager.requestRenegotiation({ iceRestart: pcState === 'disconnected' });
        } else if (isHostRef.current && !manager.makingOffer && (!manager.dataChannel || manager.isConnectionBroken() || pcState === 'new' || pcState === 'disconnected')) {
          manager.initiateOffer({ iceRestart: pcState === 'disconnected' }).catch(() => {});
        }
      }

      const socket = getSocket(token);
      socket.emit('accept-transfer', { sessionId, batchId: currentBatchId }, async (ackRes) => {
        if (ackRes && !ackRes.ok && currentBatchId) {
          await api
            .patch(`/transfers/batch/${currentBatchId}/status`, { status: 'IN_PROGRESS' })
            .catch(() => {});
        }
      });
    } catch (err) {
      setError(err.message || 'Failed to initialize transfer reception');
    } finally {
      setAcceptBusy(false);
    }
  };

  const pauseActiveTransfer = async () => {
    if (!sessionId || stage !== 'streaming' || status !== 'IN_PROGRESS') return;
    const currentBatchId = activeBatchRef.current?.batchId || batchId;

    pauseControllerRef.current.pause();
    setStatus('PAUSED');
    setPausedBy({ id: user?.id, username: user?.username, isSelf: true });
    setWatchdogAlert('');
    appendLog('You paused the transfer', 'info');

    const liveCh = peerManagerRef.current?.getLiveChannel() || dataChannelRef.current;
    safeSendControl(liveCh, {
      type: 'TRANSFER_PAUSE',
      batchId: currentBatchId,
      by: { id: user?.id, username: user?.username },
    });

    getSocket(token).emit('pause-transfer', { sessionId, batchId: currentBatchId });
  };

  const resumeActiveTransfer = async () => {
    if (!sessionId || status !== 'PAUSED') return;
    const currentBatchId = activeBatchRef.current?.batchId || batchId;

    pauseControllerRef.current.resume();
    setStatus('IN_PROGRESS');
    setPausedBy(null);
    lastByteTimestampRef.current = Date.now();
    appendLog('You resumed the transfer', 'accent');

    const liveCh = peerManagerRef.current?.getLiveChannel() || dataChannelRef.current;
    safeSendControl(liveCh, {
      type: 'TRANSFER_RESUME',
      batchId: currentBatchId,
      by: { id: user?.id, username: user?.username },
    });

    getSocket(token).emit('resume-transfer', { sessionId, batchId: currentBatchId });
  };

  const declineIncomingTransfer = async () => {
    if (!sessionId) return;
    const currentBatchId = transfer?.batchId || activeBatchRef.current?.batchId || batchId;
    const socket = getSocket(token);

    socket.emit(
      'reject-transfer',
      { sessionId, batchId: currentBatchId, reason: 'Declined by receiver' },
      async (ackRes) => {
        if (!ackRes?.ok && currentBatchId) {
          await api
            .patch(`/transfers/batch/${currentBatchId}/status`, { status: 'REJECTED' })
            .catch(() => {});
        }
      }
    );

    setStatus('REJECTED');
    setStage('declined');
    setIncomingBatchPending(false);
    appendLog('You declined incoming transfer', 'error');
    fetchHistory();
  };

  const cancelActiveTransfer = async () => {
    if (!sessionId) return;
    const currentBatchId = activeBatchRef.current?.batchId || batchId;
    await stopActiveStreams();
    pendingIncomingRef.current = null;

    const socket = getSocket(token);
    socket.emit(
      'cancel-transfer',
      { sessionId, batchId: currentBatchId, reason: `Cancelled by @${user?.username || 'peer'}` },
      async (ackRes) => {
        if (!ackRes?.ok && currentBatchId) {
          await api
            .patch(`/transfers/batch/${currentBatchId}/status`, { status: 'CANCELLED' })
            .catch(() => {});
        }
      }
    );

    setStatus('CANCELLED');
    setStage('cancelled');
    setIncomingBatchPending(false);
    setWatchdogAlert('');
    setPeerStatus('Room open — ready for new batch');
    appendLog('You cancelled transfer — room stays active for a fresh batch', 'error');
    fetchHistory();
  };

  const acknowledgeReceipt = () => {
    const currentBatchId = activeBatchRef.current?.batchId || batchId;
    return acknowledgeBatchReceipt(currentBatchId, allVerified);
  };

  const sendNewBatchInRoom = async (files) => {
    if (!sessionId || !files || files.length === 0) return;

    if (
      stageRef.current === 'connecting_tunnel' ||
      stageRef.current === 'streaming' ||
      stageRef.current === 'awaiting_approval' ||
      incomingBatchPending
    ) {
      setError('A transfer is already active in this room — wait for it to finish.');
      return;
    }

    setError('');
    setWatchdogAlert('');
    setProgress(null);
    setVerificationResults([]);
    setAllVerified(false);
    setAcknowledged(false);
    setIncomingBatchPending(false);

    try {
      const readyKey = await waitForEncryptionKey(5000);
      if (!readyKey) {
        setError('Encryption key is still synchronizing with your peer. Try again in a second.');
        return;
      }

      const { fileEntries, metadataPayload } = await prepareFileEntries(files);

      const { data } = await api.post(`/transfers/${sessionId}/batch`, {
        files: metadataPayload,
      });

      const createdBatchId = data.transfer.batchId;

      activeBatchRef.current = {
        batchId: createdBatchId,
        role: 'sender',
        senderId: user?.id,
        senderUsername: user?.username,
        receiverId: data.transfer.receiver?._id || data.transfer.receiver,
        receiverUsername: data.transfer.receiver?.username || peerUsername,
        files: data.transfer.files,
        totalBytes: data.transfer.totalSize,
      };

      activePayloadRef.current = {
        batchId: createdBatchId,
        fileEntries,
        aesKey: readyKey,
      };

      setBatchId(createdBatchId);
      setBatchDirection('outgoing');
      setTransfer(data.transfer);
      setStatus('PENDING_ACCEPT');
      setStage('awaiting_approval');
      setPeerStatus(`Waiting for @${peerUsername || 'peer'} to accept new batch…`);
      appendLog(`Offered ${files.length} file(s) to @${peerUsername || 'peer'} in active room`, 'accent');

      const socket = getSocket(token);
      socket.emit(
        'new-batch-offer',
        {
          sessionId,
          batchId: createdBatchId,
          files: metadataPayload,
        },
        (ackRes) => {
          if (ackRes && !ackRes.ok) {
            setError(ackRes.message || 'Failed to offer new batch in room');
          }
        }
      );
    } catch (err) {
      setHashingState(null);
      setError(err.response?.data?.message || err.message || 'Failed to prepare new batch');
    }
  };

  const closeAndLeaveRoom = async () => {
    const activeId = sessionIdRef.current;
    const currentBatchId = activeBatchRef.current?.batchId || batchId;
    if (activeId) {
      intentionallyLeftRef.current = activeId;
    }

    if (activeId && token) {
      try {
        getSocket(token).emit('leave-room', {
          sessionId: activeId,
          batchId: currentBatchId,
        });
      } catch {
        // Proceed with local cleanup even if socket is disconnected
      }
    }

    await destroyPeerConnection();
    activePayloadRef.current = null;
    pendingIncomingRef.current = null;
    activeBatchRef.current = null;
    aesKeyRef.current = null;
    isHostRef.current = false;
    roomTokenRef.current = '';
    setSessionId(null);
    setBatchId(null);
    setRoomRole(null);
    setBatchDirection(null);
    setConnectionMode('QR_LINK');
    setRoomCode('');
    setRoomCodeExpiresAt(null);
    setSafetyCode('');
    setPeerUsername('');
    setRoomHashFragment('');
    setShareUrl('');
    setShowQrModal(false);
    setTransfer(null);
    setStatus('PENDING_ACCEPT');
    setStage('idle');
    setProgress(null);
    setConnectionState('');
    setConnectionRoute('');
    setVerificationResults([]);
    setAllVerified(false);
    setAcknowledged(false);
    setIncomingBatchPending(false);
    setWatchdogAlert('');
    setError('');
    setLogs([]);
    fetchHistory();
  };

  const retryPeerConnection = async () => {
    const activeId = sessionIdRef.current;
    if (!activeId || !token) return;
    setError('');
    setWatchdogAlert('');
    appendLog('Retrying peer connection…', 'info');

    try {
      const cfg = await fetchIceServersConfig(true);
      iceConfigRef.current = cfg;
      setRelayConfigured(Boolean(cfg.relayConfigured));

      const manager = ensurePeerManager(activeId, isHostRef.current);
      manager.updateIceServers(cfg.iceServers, cfg.relayConfigured);
      if (isHostRef.current) {
        await manager.initiateOffer({ iceRestart: true });
      } else {
        manager.requestRenegotiation({ iceRestart: true });
      }
    } catch (err) {
      setWatchdogAlert(err?.message || 'Unable to retry connection right now');
    }
  };

  const clearLeftRoomGuard = useCallback((targetId) => {
    if (!targetId || intentionallyLeftRef.current === targetId) {
      intentionallyLeftRef.current = null;
    }
  }, []);

  return (
    <TransferContext.Provider
      value={{
        history,
        historyLoading,
        fetchHistory,
        deleteRoomLog,
        clearAllRoomLogs,
        friends,
        incomingRequests,
        outgoingRequests,
        friendsLoading,
        fetchFriends,
        incomingInvite,
        setIncomingInvite,
        connectWithOnlineFriend,
        respondToFriendInvite,
        sessionId,
        batchId,
        roomRole,
        batchDirection,
        connectionMode,
        roomCode,
        roomCodeExpiresAt,
        safetyCode,
        peerUsername,
        roomHashFragment,
        shareUrl,
        showQrModal,
        setShowQrModal,
        transfer,
        peerStatus,
        stage,
        status,
        pausedBy,
        connectionState,
        connectionRoute,
        relayConfigured,
        retryPeerConnection,
        hashingState,
        verificationResults,
        allVerified,
        acknowledged,
        ackBusy,
        acceptBusy,
        loadingSession,
        incomingBatchPending,
        hasDecryptionKey,
        watchdogAlert,
        roomClosedNotice,
        setRoomClosedNotice,
        error,
        logs,
        createRoomSession,
        joinRoomAsReceiver,
        joinRoomByShortCode,
        acceptIncomingTransfer,
        declineIncomingTransfer,
        pauseActiveTransfer,
        resumeActiveTransfer,
        cancelActiveTransfer,
        acknowledgeReceipt,
        sendNewBatchInRoom,
        closeAndLeaveRoom,
        clearLeftRoomGuard,
      }}
    >
      <TransferProgressContext.Provider value={progress}>
        {children}
      </TransferProgressContext.Provider>
    </TransferContext.Provider>
  );
};

export const useTransferProgress = () => useContext(TransferProgressContext);

export const useTransfer = () => {
  const ctx = useContext(TransferContext);
  if (!ctx) {
    throw new Error('useTransfer must be used inside TransferProvider');
  }
  return ctx;
};
