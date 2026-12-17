const onlineUsers = new Map();

export const addUserSocket = (userId, socketId) => {
  const key = String(userId);
  let sockets = onlineUsers.get(key);
  const wasOffline = !sockets || sockets.size === 0;
  if (!sockets) {
    sockets = new Set();
    onlineUsers.set(key, sockets);
  }
  sockets.add(socketId);
  return { becameOnline: wasOffline, count: sockets.size };
};

export const removeUserSocket = (userId, socketId) => {
  const key = String(userId);
  const sockets = onlineUsers.get(key);
  if (!sockets) {
    return { becameOffline: false, count: 0 };
  }
  sockets.delete(socketId);
  if (sockets.size === 0) {
    onlineUsers.delete(key);
    return { becameOffline: true, count: 0 };
  }
  return { becameOffline: false, count: sockets.size };
};

export const isUserOnline = (userId) => {
  const sockets = onlineUsers.get(String(userId));
  return Boolean(sockets && sockets.size > 0);
};

export const getUserSocketIds = (userId) => {
  const sockets = onlineUsers.get(String(userId));
  return sockets ? Array.from(sockets) : [];
};
