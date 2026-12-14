import { io } from 'socket.io-client';

let socketInstance = null;

export const getSocket = (token) => {
  const authToken = token || localStorage.getItem('drift_drop_token');
  const socketUrl = import.meta.env.VITE_SOCKET_URL || window.location.origin;

  if (socketInstance) {
    if (authToken && socketInstance.auth?.token !== authToken) {
      socketInstance.auth = { token: authToken };
      if (socketInstance.connected) {
        socketInstance.disconnect();
      }
      socketInstance.connect();
    } else if (!socketInstance.connected) {
      socketInstance.connect();
    }
    return socketInstance;
  }

  socketInstance = io(socketUrl, {
    auth: { token: authToken },
    transports: ['websocket', 'polling'],
    autoConnect: true,
  });

  return socketInstance;
};

export const disconnectSocket = () => {
  if (socketInstance) {
    socketInstance.disconnect();
    socketInstance = null;
  }
};
