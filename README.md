# Drift Drop — Encrypted Peer-to-Peer Large File Transfer System

A production-ready MERN + WebRTC web application for **end-to-end encrypted, peer-to-peer (P2P) large file transfers** (multi-gigabyte installers, `.iso`, `.zip`, `.pdf`, `.docx`) over local Wi-Fi (QR pairing) and long-range internet connections (encrypted share links + STUN/TURN NAT traversal).

---

## Key Features

- **Zero Server Payload Buffering:** Strict separation between Control Plane (MERN + Socket.IO) and Data Plane (WebRTC `RTCDataChannel`). File bytes never touch Node.js or MongoDB.
- **Client-Side AES-256-GCM Encryption:** Ephemeral 256-bit `AES-GCM` keys are generated via `window.crypto.subtle` and placed **exclusively in the URL `#key=` hash fragment**, ensuring the backend never sees decryption keys. Every 64 KB chunk uses a unique 12-byte random IV.
- **64 KB Chunking & Backpressure Control:** Streams files via `File.slice()` in `65,536`-byte chunks and pauses whenever `dataChannel.bufferedAmount > 4 MB`, resuming on `bufferedamountlow` so multi-GB files do not exhaust browser RAM.
- **Direct-to-Disk Streaming:** Uses the File System Access API (`window.showSaveFilePicker` / `window.showDirectoryPicker`) to stream decrypted chunks directly to disk, with an automatic Blob-stream fallback for unsupported browsers.
- **Incremental SHA-256 Integrity Verification:** Computes full-file SHA-256 hashes in 2 MB slices on the sender and verifies incoming decrypted chunks on the receiver before logging final **Acknowledge Receipt** in MongoDB.
- **Authenticated Signaling & Audit Logs:** JWT-protected REST APIs, `express-validator` input validation, `helmet`, rate limiting, and JWT-authenticated Socket.IO room handshakes with explicit **Accept / Decline / Acknowledge** workflows.

---

## System Architecture (Control Plane vs. Data Plane)

```mermaid
flowchart LR
    subgraph Sender["Sender Browser"]
        S_UI["React UI + QR Generator"]
        S_CRYPTO["Web Crypto AES-256-GCM + SHA-256"]
        S_CHUNK["64 KB Chunker + 4 MB Backpressure"]
        S_RTC["RTCDataChannel"]
        S_UI --> S_CRYPTO --> S_CHUNK --> S_RTC
    end

    subgraph Control["Control Plane (Node.js + Express + Socket.IO + MongoDB)"]
        API["REST API (/api/auth, /api/transfers)"]
        SIG["Authenticated Socket.IO Signaling"]
        DB[("MongoDB: Users & TransferLogs")]
        API --> DB
        SIG --> DB
    end

    subgraph Receiver["Receiver Browser"]
        R_UI["QR Scanner / Accept Prompt"]
        R_RTC["RTCDataChannel"]
        R_DEC["AES-256-GCM Decrypt + SHA-256 Verify"]
        R_DISK["showSaveFilePicker Disk Stream"]
        R_RTC --> R_DEC --> R_DISK
    end

    S_UI <-->|"JWT Auth, Metadata, SDP/ICE, ACK"| Control
    R_UI <-->|"JWT Auth, Accept/Reject, SDP/ICE, ACK"| Control
    S_RTC <==>|"Encrypted 64 KB Binary Frames (STUN / TURN)"| R_RTC
```

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | React 18, Vite, React Router v6, Axios, Socket.IO Client, `qrcode.react`, `html5-qrcode`, `lucide-react` |
| **Cryptography & Streaming** | Web Crypto API (`AES-256-GCM`, `SHA-256`), Incremental FIPS 180-4 SHA-256, File System Access API (`showSaveFilePicker`) |
| **P2P Transport** | WebRTC (`RTCPeerConnection`, `RTCDataChannel`, dynamic STUN + `coturn` TURN configuration) |
| **Backend (Control Plane)** | Node.js, Express.js (MVC), Socket.IO, Mongoose, JWT (`jsonwebtoken`), `bcryptjs`, `express-validator`, `helmet`, `express-rate-limit` |
| **Database** | MongoDB |

---

## Directory Structure

```text
Drift_Drop/
├── README.md
├── implement.txt
├── PROJECT_REPORT_GUIDE.md
├── .gitignore
├── server/
│   ├── .env.example
│   ├── package.json
│   ├── server.js
│   ├── config/
│   │   └── db.js
│   ├── models/
│   │   ├── User.js
│   │   └── TransferLog.js
│   ├── controllers/
│   │   ├── authController.js
│   │   └── transferController.js
│   ├── routes/
│   │   ├── authRoutes.js
│   │   └── transferRoutes.js
│   ├── middlewares/
│   │   ├── authMiddleware.js
│   │   ├── validateRequest.js
│   │   └── errorMiddleware.js
│   ├── validators/
│   │   ├── authValidator.js
│   │   └── transferValidator.js
│   └── sockets/
│       └── signalingHandler.js
└── client/
    ├── .env.example
    ├── package.json
    ├── vite.config.js
    ├── index.html
    └── src/
        ├── main.jsx
        ├── App.jsx
        ├── index.css
        ├── context/
        │   └── AuthContext.jsx
        ├── services/
        │   ├── api.js
        │   └── socket.js
        ├── utils/
        │   ├── crypto.js
        │   ├── fileChunker.js
        │   └── webrtc.js
        ├── components/
        │   ├── Navbar.jsx
        │   ├── FileDropzone.jsx
        │   ├── QrShareModal.jsx
        │   ├── QrScanner.jsx
        │   ├── AcceptPrompt.jsx
        │   └── TransferProgress.jsx
        └── pages/
            ├── AuthPage.jsx
            ├── DashboardPage.jsx
            └── ReceivePage.jsx
```

---

## Environment Variables

### `server/.env` (copy from `server/.env.example`)
```env
PORT=5000
NODE_ENV=development
MONGO_URI=mongodb://127.0.0.1:27017/drift_drop
JWT_SECRET=replace_with_a_strong_random_secret_at_least_32_chars
JWT_EXPIRES_IN=7d
CLIENT_URL=http://localhost:5173
```

### `client/.env` (copy from `client/.env.example`)
```env
VITE_API_URL=http://localhost:5000/api
VITE_SOCKET_URL=http://localhost:5000
VITE_STUN_URL=stun:stun.l.google.com:19302
VITE_TURN_URL=
VITE_TURN_USER=
VITE_TURN_PASS=
```

---

## Local Installation & Running

1. **Install dependencies:**
   ```bash
   cd server && npm install
   cd ../client && npm install
   ```

2. **Create `.env` files:**
   ```bash
   cp server/.env.example server/.env
   cp client/.env.example client/.env
   ```

3. **Start MongoDB** (local service or MongoDB Atlas URI in `server/.env`).

4. **Run backend and frontend:**
   ```bash
   # Terminal 1
   cd server && npm run dev

   # Terminal 2
   cd client && npm run dev
   ```

5. Open `http://localhost:5173` in two browser windows (normal + incognito) to test end-to-end encrypted P2P transfers.
6. Health check endpoint: `GET http://localhost:5000/api/health`.

---

## Cloud Deployment Guide

### 1. Backend on Render or Railway
1. Create a new Web Service pointing to `server/`.
2. Set Build Command: `npm install`
3. Set Start Command: `npm start`
4. Configure environment variables:
   - `NODE_ENV=production`
   - `MONGO_URI=<your-mongodb-atlas-uri>`
   - `JWT_SECRET=<strong-64-char-random-secret>`
   - `CLIENT_URL=https://<your-frontend-domain>.vercel.app`
5. Set Health Check Path to `/api/health`.

### 2. Frontend on Vercel or Netlify
1. Import repository and set Root Directory to `client`.
2. Build Command: `npm run build` | Output Directory: `dist`.
3. Add SPA rewrite rule (`/* -> /index.html`) so `/receive/:sessionId` routes load properly on direct link visits.
4. Set environment variables:
   - `VITE_API_URL=https://<your-backend-host>/api`
   - `VITE_SOCKET_URL=https://<your-backend-host>`
   - `VITE_STUN_URL=stun:stun.l.google.com:19302`
   - `VITE_TURN_URL=turn:<your-coturn-host>:3478`
   - `VITE_TURN_USER=<turn-username>`
   - `VITE_TURN_PASS=<turn-password>`

### 3. Optional Self-Hosted TURN (`coturn`) for Symmetric NAT / 4G / 5G
For transfers across strict corporate firewalls or mobile carrier CGNAT where direct STUN hole-punching fails, deploy `coturn` on an Ubuntu VPS with UDP/TCP port `3478` (and `49152-65535` relay range) open, and populate `VITE_TURN_URL`, `VITE_TURN_USER`, and `VITE_TURN_PASS`.
