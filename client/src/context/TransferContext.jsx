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
  computeFileSha256,
  exportKeyToBase64Url,
  generateEncryptionKey,
  importKeyFromBase64Url,
} from '../utils/crypto.js';
import {
  attachReceiverStream,
  formatHandshakeTimeoutError,
  prepareDiskWriters,
  sanitizeFileName,
  sendFilesOverChannel,
} from '../utils/fileChunker.js';
import { PeerConnectionManager } from '../utils/webrtc.js';

const TransferContext = createContext(null);

const formatTimeStamp = () =>
  new Date().toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });

export const TransferProvider = ({ children }) => {
  const { token, user } = useAuth();

  // Persistent Transfer Logs history
  const [history, setHistory] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Active room & current batch state
  const [sessionId, setSessionId] = useState(null);
  const [batchId, setBatchId] = useState(null);
  const [roomRole, setRoomRole] = useState(null); // 'sender' (host) | 'receiver' (guest)
  const [batchDirection, setBatchDirection] = useState(null); // 'outgoing' | 'incoming'
  const [peerUsername, setPeerUsername] = useState('');
  const [roomHashFragment, setRoomHashFragment] = useState('');
  const [shareUrl, setShareUrl] = useState('');
  const [showQrModal, setShowQrModal] = useState(false);
  const [transfer, setTransfer] = useState(null);
  const [peerStatus, setPeerStatus] = useState('Waiting for peer…');
  const [stage, setStage] = useState('idle');
  const [status, setStatus] = useState('PENDING_ACCEPT');
  const [connectionState, setConnectionState] = useState('');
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
  const dataChannelRef = useRef(null);
  const abortControllerRef = useRef(null);
  const receiverStreamRef = useRef(null);
  const incomingMessageHandlerRef = useRef(null);
  const aesKeyRef = useRef(null);
  const activePayloadRef = useRef(null);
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

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    roomRoleRef.current = roomRole;
  }, [roomRole]);

  useEffect(() => {
    stageRef.current = stage;
  }, [stage]);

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
      const { data } = await api.get('/transfers');
      setHistory(data.transfers || []);
    } catch {
      // Non-fatal if history fetch fails
    } finally {
      setHistoryLoading(false);
    }
  }, [token]);

  useEffect(() => {
    fetchHistory();
  }, [fetchHistory]);

  // Keep Transfer Logs updated in real time via personal user room, keyed by batchId
  useEffect(() => {
    if (!token) return undefined;
    const socket = getSocket(token);

    const onTransferLogUpdated = ({ transfer: updatedTransfer }) => {
      if (!updatedTransfer) return;
      const itemKey = updatedTransfer.batchId || updatedTransfer.sessionId;
      if (!itemKey) return;

      setHistory((prev) => {
        const idx = prev.findIndex(
          (item) => (item.batchId || item.sessionId) === itemKey
        );
        if (idx === -1) {
          return [updatedTransfer, ...prev].slice(0, 30);
        }
        const next = [...prev];
        next[idx] = updatedTransfer;
        return next;
      });
    };

    socket.on('transfer-log-updated', onTransferLogUpdated);
    return () => {
      socket.off('transfer-log-updated', onTransferLogUpdated);
    };
  }, [token]);

  // Attempt-bound connection diagnostic watchdog (20s) & active stream stall watchdog (15s)
  useEffect(() => {
    if (stage !== 'connecting_tunnel' && stage !== 'streaming') {
      setWatchdogAlert('');
      return undefined;
    }

    const boundAttemptId = attemptIdRef.current;
    const startedAt = Date.now();
    if (stage === 'streaming' && lastByteTimestampRef.current === 0) {
      lastByteTimestampRef.current = Date.now();
    }

    const interval = setInterval(() => {
      if (attemptIdRef.current !== boundAttemptId) {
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
        if (now - startedAt >= 20000) {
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
  }, [stage, connectionState]);

  const stopActiveStreams = useCallback(async () => {
    attemptIdRef.current += 1;
    incomingMessageHandlerRef.current = null;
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
    if (peerManagerRef.current) {
      peerManagerRef.current.destroy();
      peerManagerRef.current = null;
    }
  }, [stopActiveStreams]);

  useEffect(() => {
    if (!token) {
      destroyPeerConnection();
      activeBatchRef.current = null;
      isHostRef.current = false;
      roomTokenRef.current = '';
      setSessionId(null);
      setBatchId(null);
      setRoomRole(null);
      setBatchDirection(null);
      setPeerUsername('');
      setRoomHashFragment('');
      setStage('idle');
      setTransfer(null);
      setHistory([]);
    }
  }, [token, destroyPeerConnection]);

  const acknowledgeBatchReceipt = useCallback(
    async (targetBatchId, isVerified) => {
      const activeSessId = sessionIdRef.current;
      const batch = activeBatchRef.current;

      // Strict guard: only the receiver of the current batch may ever emit ACK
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

      const controller = attachReceiverStream({
        attachDirectOnMessage: false,
        aesKey: aesKeyRef.current,
        batchId: targetBatchId,
        expectedFiles,
        preopenedWriters,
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
          setStatus('CANCELLED');
          setStage('cancelled');
          setWatchdogAlert('');
          appendLog(reason || 'Transfer cancelled by peer', 'error');
        },
        onError: (err) => {
          receiverStreamRef.current = null;
          incomingMessageHandlerRef.current = null;
          pendingIncomingRef.current = null;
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
    [token, user?.id, appendLog, acknowledgeBatchReceipt]
  );

  const ensurePeerManager = useCallback(
    (activeSessionId, isHostFlag) => {
      if (peerManagerRef.current && peerManagerRef.current.sessionId === activeSessionId && !peerManagerRef.current.destroyed) {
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
        onDiagnostic: (message, level) => {
          appendLog(message, level);
        },
        onStateChange: (state) => {
          setConnectionState(state);
          if (state === 'connected') {
            setWatchdogAlert('');
            setPeerStatus('Direct encrypted tunnel active');
          } else if (state === 'failed') {
            if (stageRef.current === 'connecting_tunnel' || stageRef.current === 'streaming') {
              setWatchdogAlert(
                'Direct peer connection blocked by network/firewall — a relay server may be required'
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
            // If receiver was waiting in connecting_tunnel, transition strictly when open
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
          if (incomingMessageHandlerRef.current) {
            incomingMessageHandlerRef.current(rawData);
          }
        },
        onError: (err) => {
          // Only surface fatal negotiation errors if an active batch was in flight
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
    [token, appendLog]
  );

  const runOutgoingStream = useCallback(
    async (payload) => {
      const activeSessId = sessionIdRef.current;
      if (!activeSessId || !token) return;

      const socket = getSocket(token);
      await stopActiveStreams();

      attemptIdRef.current += 1;
      const currentAttemptId = attemptIdRef.current;

      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      const totalBytes = payload.fileEntries.reduce((sum, entry) => sum + entry.file.size, 0);
      const manager = ensurePeerManager(activeSessId, isHostRef.current);

      setStage('connecting_tunnel');
      setStatus('IN_PROGRESS');
      setWatchdogAlert('');

      try {
        // Trigger negotiation only if persistent tunnel is not open yet
        if (!manager.isChannelOpen()) {
          if (isHostRef.current) {
            const pcState = manager.pc?.connectionState;
            if (!manager.dataChannel || manager.isConnectionBroken() || pcState === 'new' || pcState === 'disconnected') {
              manager.initiateOffer({ iceRestart: pcState === 'disconnected' }).catch(() => {});
            }
          } else {
            const pcState = manager.pc?.connectionState;
            if (!manager.dataChannel || manager.isConnectionBroken() || pcState === 'new' || pcState === 'disconnected') {
              manager.requestRenegotiation({ iceRestart: pcState === 'disconnected' });
            }
          }
        }

        const result = await sendFilesOverChannel({
          getChannel: () => peerManagerRef.current?.getLiveChannel() || dataChannelRef.current,
          getPeerConnection: () => peerManagerRef.current?.pc,
          batchId: payload.batchId,
          fileEntries: payload.fileEntries,
          aesKey: payload.aesKey,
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

        if (!result?.aborted && !abortController.signal.aborted && attemptIdRef.current === currentAttemptId) {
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

  // Global Socket.IO room event listeners for the active session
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

    const onPeerJoined = ({ peer, peerUsername: joinedName, initiator }) => {
      const name = joinedName || peer?.username || 'peer';
      const amHost = typeof initiator === 'boolean' ? initiator : isHostRef.current;
      isHostRef.current = amHost;

      setPeerUsername(name);
      setPeerStatus(`Connected with @${name}`);
      appendLog(`Peer @${name} verified room token and joined`, 'accent');
      setStage((prev) => (prev === 'waiting_peer' ? 'awaiting_approval' : prev));

      const manager = ensurePeerManager(sessionId, amHost);
      // Host proactively establishes the single persistent 'drift-data' tunnel on join
      if (amHost && !manager.isChannelOpen()) {
        manager.initiateOffer().catch((err) => {
          appendLog(`Handshake offer error: ${err?.message || 'failed'}`, 'error');
        });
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
      setPeerStatus(`@${peerName} accepted batch`);
      setStatus('IN_PROGRESS');
      setStage('connecting_tunnel');
      setShowQrModal(false);
      setWatchdogAlert('');
      appendLog(`@${peerName} accepted batch — preparing stream`, 'accent');

      await runOutgoingStream(payload);
    };

    const onTransferRejected = ({ reason }) => {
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
    socket.on('renegotiate-request', onRenegotiateRequest);
    socket.on('transfer-accepted', onTransferAccepted);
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
      socket.off('renegotiate-request', onRenegotiateRequest);
      socket.off('transfer-accepted', onTransferAccepted);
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
    runOutgoingStream,
    stopActiveStreams,
    destroyPeerConnection,
    fetchHistory,
    appendLog,
  ]);

  const prepareFileEntries = async (files) => {
    const fileEntries = [];
    const metadataPayload = [];

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      const safeName = sanitizeFileName(file.name);
      setHashingState({
        fileName: safeName,
        index: i + 1,
        total: files.length,
        percent: 0,
      });

      const sha256Hash = await computeFileSha256(file, (pct) => {
        setHashingState({
          fileName: safeName,
          index: i + 1,
          total: files.length,
          percent: pct,
        });
      });

      fileEntries.push({ file, sha256Hash });
      metadataPayload.push({
        fileName: safeName,
        fileSize: file.size,
        mimeType: file.type || 'application/octet-stream',
        sha256Hash,
      });
    }

    setHashingState(null);
    return { fileEntries, metadataPayload };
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
    setPeerUsername('');
    setLogs([]);

    try {
      const { fileEntries, metadataPayload } = await prepareFileEntries(files);

      const aesKey = await generateEncryptionKey();
      const exportedKey = await exportKeyToBase64Url(aesKey);
      aesKeyRef.current = aesKey;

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

      // Bind signaling listeners immediately before joining room
      ensurePeerManager(createdSessionId, true);
      const socket = getSocket(token);
      socket.emit('join-room', { sessionId: createdSessionId, role: 'sender' });

      const generatedUrl = `${window.location.origin}/receive/${createdSessionId}#key=${exportedKey}&token=${roomAccessToken}`;
      setSessionId(createdSessionId);
      setBatchId(createdBatchId);
      setRoomRole('sender');
      setBatchDirection('outgoing');
      setTransfer(data.transfer);
      setShareUrl(generatedUrl);
      setStatus('PENDING_ACCEPT');
      setStage('waiting_peer');
      setPeerStatus('Waiting for peer to join…');
      setShowQrModal(true);
      appendLog('Created locked room and encrypted share link', 'accent');
      fetchHistory();
      return createdSessionId;
    } catch (err) {
      setHashingState(null);
      setError(err.response?.data?.message || err.message || 'Failed to prepare transfer session');
      return null;
    }
  };

  const joinRoomAsReceiver = useCallback(
    async (targetSessionId, keyFromHash, tokenFromHash) => {
      if (!targetSessionId || !token) return;

      if (intentionallyLeftRef.current === targetSessionId) {
        return;
      }
      if (sessionIdRef.current === targetSessionId && roomRoleRef.current === 'receiver') {
        return;
      }

      setRoomClosedNotice('');
      setError('');
      setWatchdogAlert('');
      setLoadingSession(true);
      setHasDecryptionKey(Boolean(keyFromHash && tokenFromHash));

      try {
        await destroyPeerConnection();
        setLogs([]);

        if (keyFromHash) {
          aesKeyRef.current = await importKeyFromBase64Url(keyFromHash);
        }

        const { data } = await api.get(`/transfers/${targetSessionId}`, {
          headers: tokenFromHash ? { 'X-Room-Token': tokenFromHash } : {},
        });

        const hostUsername = data.transfer.host?.username || data.transfer.sender?.username || 'peer';
        const targetBatchId = data.transfer.batchId;

        isHostRef.current = false;
        roomTokenRef.current = tokenFromHash || '';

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

        // Pre-bind PeerConnectionManager (answerer) before emitting join-room so offer is never missed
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
        setBatchId(targetBatchId);
        setRoomRole('receiver');
        setBatchDirection('incoming');
        setPeerUsername(hostUsername);
        setRoomHashFragment(
          keyFromHash && tokenFromHash ? `#key=${keyFromHash}&token=${tokenFromHash}` : ''
        );
        setTransfer(data.transfer);
        setStatus(data.transfer.status);
        setShareUrl('');
        setVerificationResults([]);
        setAllVerified(false);
        setProgress(null);

        if (data.transfer.status === 'REJECTED') {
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

  const acceptIncomingTransfer = async () => {
    if (!transfer || !aesKeyRef.current || !sessionId) return;

    const currentBatchId = transfer.batchId || activeBatchRef.current?.batchId || batchId;
    setError('');
    setAcceptBusy(true);

    try {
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

      // Arm receiver stream BEFORE emitting accept-transfer so early packets are never lost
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
        appendLog('You accepted batch — waiting for encrypted peer tunnel', 'accent');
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

  /**
   * Sends a new batch (forward or reverse direction) inside the existing locked room
   * via POST /api/transfers/:sessionId/batch + new-batch-offer socket signaling.
   */
  const sendNewBatchInRoom = async (files) => {
    if (!sessionId || !aesKeyRef.current || !files || files.length === 0) return;

    setError('');
    setWatchdogAlert('');
    setProgress(null);
    setVerificationResults([]);
    setAllVerified(false);
    setAcknowledged(false);
    setIncomingBatchPending(false);

    try {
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
        aesKey: aesKeyRef.current,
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
      fetchHistory();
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
    setPeerUsername('');
    setRoomHashFragment('');
    setShareUrl('');
    setShowQrModal(false);
    setTransfer(null);
    setStatus('PENDING_ACCEPT');
    setStage('idle');
    setProgress(null);
    setConnectionState('');
    setVerificationResults([]);
    setAllVerified(false);
    setAcknowledged(false);
    setIncomingBatchPending(false);
    setWatchdogAlert('');
    setError('');
    setLogs([]);
    fetchHistory();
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
        sessionId,
        batchId,
        roomRole,
        batchDirection,
        peerUsername,
        roomHashFragment,
        shareUrl,
        showQrModal,
        setShowQrModal,
        transfer,
        peerStatus,
        stage,
        status,
        connectionState,
        hashingState,
        progress,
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
        acceptIncomingTransfer,
        declineIncomingTransfer,
        cancelActiveTransfer,
        acknowledgeReceipt,
        sendNewBatchInRoom,
        closeAndLeaveRoom,
        clearLeftRoomGuard,
      }}
    >
      {children}
    </TransferContext.Provider>
  );
};

export const useTransfer = () => {
  const ctx = useContext(TransferContext);
  if (!ctx) {
    throw new Error('useTransfer must be used inside TransferProvider');
  }
  return ctx;
};
