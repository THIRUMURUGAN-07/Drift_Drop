import http from 'http';
import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import mongoose from 'mongoose';
import { Server } from 'socket.io';
import connectDB from './config/db.js';
import authRoutes from './routes/authRoutes.js';
import transferRoutes from './routes/transferRoutes.js';
import roomRoutes from './routes/roomRoutes.js';
import friendRoutes from './routes/friendRoutes.js';
import registerSignalingHandler from './sockets/signalingHandler.js';
import { sanitizeRequest } from './middlewares/validateRequest.js';
import { notFoundHandler, errorHandler } from './middlewares/errorMiddleware.js';

dotenv.config();

const app = express();
app.set('trust proxy', 1);
const httpServer = http.createServer(app);

const clientOrigin = (process.env.CLIENT_URL || 'http://localhost:5173').trim().replace(/\/+$/, '');

// Security & CORS middlewares (Control plane only; no file buffers touch this server)
app.use(
  helmet({
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: true,
    },
    xContentTypeOptions: true,
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'no-referrer' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://accounts.google.com/gsi/client'],
        styleSrc: ["'self'", 'https://fonts.googleapis.com', 'https://accounts.google.com/gsi/style', "'unsafe-inline'"],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://lh3.googleusercontent.com'],
        frameSrc: ["'self'", 'https://accounts.google.com/gsi/'],
        connectSrc: [
          "'self'",
          clientOrigin,
          'https://accounts.google.com/gsi/',
          'ws:',
          'wss:',
          'stun:',
          'turn:',
          'turns:',
        ],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
      },
    },
  })
);
app.use(
  cors({
    origin: clientOrigin,
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Room-Token'],
  })
);
app.use(express.json({ limit: '50kb' }));
app.use(sanitizeRequest);

// Cloud health check endpoint
app.get('/api/health', (req, res) => {
  res.status(200).json({
    success: true,
    status: 'ok',
    service: 'drift-drop-control-plane',
    uptime: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// Control plane API routes
app.use('/api/auth', authRoutes);
app.use('/api/transfers', transferRoutes);
app.use('/api/rooms', roomRoutes);
app.use('/api/friends', friendRoutes);

// Initialize Socket.IO for WebRTC signaling
const io = new Server(httpServer, {
  maxHttpBufferSize: 128 * 1024, // 128 KB cap on signaling frames
  cors: {
    origin: clientOrigin,
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

registerSignalingHandler(io);
app.set('io', io);

// 404 & centralized error handling
app.use(notFoundHandler);
app.use(errorHandler);

const PORT = process.env.PORT || 5000;

const startServer = async () => {
  await connectDB();
  httpServer.listen(PORT, () => {
    console.log(`Drift Drop control server running on port ${PORT}`);
  });
};

const shutdown = (signal) => {
  console.log(`Received ${signal} — shutting down gracefully`);
  io.close(() => {
    httpServer.close(async () => {
      await mongoose.connection.close().catch(() => {});
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(1), 8000).unref?.();
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

startServer();

export { app, httpServer, io };
