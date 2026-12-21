# Drift Drop — Encrypted Peer-to-Peer Large File Transfer System

A production-ready MERN + WebRTC web application for **end-to-end encrypted, peer-to-peer (P2P) large file transfers** (multi-gigabyte installers, `.iso`, `.zip`, `.pdf`, `.docx`) over local Wi-Fi (QR pairing) and long-range internet connections (encrypted share links + STUN/TURN NAT traversal).

---

## Key Features

- **Zero Server Payload Buffering:** Strict separation between Control Plane (MERN + Socket.IO) and Data Plane (WebRTC `RTCDataChannel`). File bytes never touch Node.js or MongoDB.
- **Dual Authentication (Google Sign-In + Email OTP + `RSA-OAEP` Payloads):** Supports instant verified onboarding via **Google Sign-In** (`@react-oauth/google` + `google-auth-library`, no OTP required) alongside manual email/password signup protected by 2048-bit `RSA-OAEP` (`SHA-256`) encrypted request payloads (`/api/auth/public-key`) and real 6-digit email OTP verification (`POST /api/auth/verify-email`, `POST /api/auth/resend-verification`, `REQUIRE_EMAIL_VERIFICATION=true` by default) via Brevo API, Resend API, or SMTP/`nodemailer`.
- **Zero-Knowledge Streaming, Worker OPFS Fallback & Packet-Level Resume:** Keeps app-layer `AES-256-GCM` encryption + single-pass `hash-wasm` streaming `SHA-256` verification (`FILE_START` → sequential packets with per-file `8-byte ivBase` → `FILE_END` hash), 16 MB double-buffered reads, 6-chunk parallel WebCrypto batches, `4 ms` receiver batch coalescing, rotating `8/16 MB` staging buffers (`MAX_PENDING_DISK_WRITES = 3`), bidirectional SCTP sizing (`14 MB / 8 MB` backpressure), rolling `2s` speed/ETA isolated inside `TransferProgressContext`, dedicated **OPFS Worker** (`createSyncAccessHandle()`) fallback with quota checks for iOS Safari / Firefox / mobile, and true packet-level **`FILE_RESUME`** on mid-transfer reconnects.
- **Pause, Resume & Mid-Transfer Cancel:** Both sender and receiver can pause and resume active streams (`PAUSED` state synced via Socket.IO + DataChannel control frames), keeping `FileSystemWritableFileStream` and `hash-wasm` state intact while freezing speed/ETA clocks and suspending the 15s stall watchdog.
- **Short Room Codes & Online Friends Direct Share (`ECDH`):** Alongside QR links (`#key=...&token=...`), supports 8-character `XXXX-XXXX` expiring Room Codes (`POST /api/rooms/join-by-code`, max 5 failed attempts / 15m) and privacy-preserving Online Friends one-click invites (`FRIEND_DIRECT`), deriving the session `AES-GCM` key locally via ephemeral `ECDH` (`P-256`) with a matching 4-digit visual safety code.
- **Expandable Room-Based Audit Logs & Safe Per-User Delete:** Stores one `RoomLog` summary per paired room (`totalBatches`, `totalFiles`, `totalBytes`, per-file breakdown, `deletedBy` soft-delete list), expandable inline on the dashboard with copyable Room ID, session duration, batch direction, and file badges—plus inline Delete/Cancel pills on **any** room status (including `WAITING` / `ACTIVE`, which removes the log only while keeping the live room open) and a `Clear All` bulk action (`DELETE /api/transfers/clear`).
- **Soft Stone Grey (`#DEDCDC`) & Midnight Navy (`#080E1E`) Tactile Pill UI:** Uniform `#DEDCDC` soft stone-grey canvas and tactile floating pill cards (`border-radius: 26px`, cool navy & `#F2F0F0` elevation — zero white, zero blue, zero warm glows), `#CECCCC` recessed wells, `#080E1E` midnight-navy pill buttons and search bar (`#DEDCDC` text), minimalist `#DEDCDC`-on-`#080E1E` SVG brand mark (`favicon.svg`), unified inside-room dropzone with Paste File (`Ctrl+V`) above the live stream card, 5-stage stepper, and dark `#080E1E` Live Session Log console.
- **Direct-to-Disk Streaming, Mobile OPFS Fallback, `0 B` Files & Integrity Verification:** Uses `window.showSaveFilePicker` / `window.showDirectoryPicker` (with duplicate filename deduplication), falls back to disk-backed **OPFS Worker** (`createSyncAccessHandle()` / `createWritable()`) on mobile browsers before Blob download (`60s` object-URL lifetime), supports empty (`0 B`) files as well as multi-GB payloads, and verifies exact packet count, byte count, and streaming `SHA-256` hash before finalizing any download.
- **Strict 3rd-Party Room Isolation & Anti-Tampering:** Each transfer session generates a 32-byte `roomAccessToken` stored as a `SHA-256` digest (`roomTokenHash`) and passed solely inside the `#key=...&token=...` URL fragment. Joining locks the room permanently (`isLocked: true`) to the two authenticated peers and binds every Socket.IO signaling event to both `socket.user.id` and `socket.id`.
- **Secure Server-Managed TURN Relay (`GET /api/transfers/ice-servers`):** Delivers dynamic UDP-first `iceServers` (`turn:*?transport=udp` → `turn:*?transport=tcp` → `turns:*?transport=tcp`) built from server-side `TURN_URLS`, `TURN_USERNAME`/`TURN_CREDENTIAL`, or ephemeral HMAC-SHA1 `coturn` REST credentials (`TURN_STATIC_AUTH_SECRET`), with `7s` mobile `disconnected` grace recovery and a **Retry Connection** control.

---

## System Architecture (Control Plane vs. Data Plane)

```mermaid
flowchart LR
    subgraph Sender["Sender Browser"]
        S_AUTH["RSA-OAEP Auth Payload Encryption"]
        S_UI["React UI + TransferContext + QR Generator"]
        S_CRYPTO["Worker AES-256-GCM + hash-wasm SHA-256"]
        S_CHUNK["Dynamic SCTP Chunker (14 MB / 8 MB Backpressure)"]
        S_RTC["Bidirectional RTCDataChannel"]
        S_UI --> S_CRYPTO --> S_CHUNK --> S_RTC
    end

    subgraph Control["Control Plane (Node.js + Express + Socket.IO + MongoDB)"]
        API["REST API (/api/auth, /api/transfers + RSA Decrypt)"]
        SIG["Socket-Bound Signaling + 2-Peer Room Lock"]
        DB[("MongoDB: Users & TransferLogs")]
        API --> DB
        SIG --> DB
    end

    subgraph Receiver["Receiver Browser"]
        R_UI["QR Scanner / Accept Prompt / Bidirectional Dropzone"]
        R_RTC["Bidirectional RTCDataChannel"]
        R_DEC["AES-256-GCM Decrypt + SHA-256 Verify"]
        R_DISK["showSaveFilePicker Disk Stream (Abortable)"]
        R_RTC --> R_DEC --> R_DISK
    end

    S_AUTH -->|"Encrypted {encryptedPayload}"| API
    S_UI <-->|"HS256 JWT, Metadata, SDP/ICE, Batch/Cancel, ACK"| Control
    R_UI <-->|"HS256 JWT + RoomToken, Accept/Reject/Cancel, ACK"| Control
    S_RTC <==>|"Indexed Encrypted Binary Frames (STUN / TURN)"| R_RTC
```

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | React 18, Vite, React Router v7, Axios, Socket.IO Client, Dedicated Web Worker + `hash-wasm`, `@react-oauth/google`, `qrcode.react`, `html5-qrcode`, `lucide-react` |
| **Cryptography & Streaming** | Web Crypto API (`RSA-OAEP` auth payloads, `ECDH P-256`, `AES-256-GCM` with per-file `ivBase`), Single-Pass WASM `SHA-256` (`hash-wasm`), 8/16 MB Batched File System Access API (`showSaveFilePicker`) |
| **P2P Transport** | WebRTC (Persistent `RTCPeerConnection` + bidirectional `RTCDataChannel`, dynamic STUN + `coturn` TURN configuration, `getStats()` route telemetry) |
| **Backend (Control Plane)** | Node.js, Express.js (MVC), Socket.IO, Mongoose 9, `google-auth-library`, HS256 JWT (`jsonwebtoken`), `bcryptjs`, `express-validator`, `helmet`, `express-rate-limit` |
| **Database** | MongoDB |

---

## Directory Structure

```text
Drift_Drop/
├── README.md
├── .gitignore
├── server/
│   ├── .env.example
│   ├── package.json
│   ├── server.js
│   ├── config/
│   │   └── db.js
│   ├── utils/
│   │   ├── emailService.js
│   │   ├── iceServers.js
│   │   ├── payloadCrypto.js
│   │   ├── presenceStore.js
│   │   ├── roomCode.js
│   │   └── roomLogHelper.js
│   ├── models/
│   │   ├── Friendship.js
│   │   ├── Room.js
│   │   ├── RoomLog.js
│   │   ├── User.js
│   │   └── TransferLog.js
│   ├── controllers/
│   │   ├── authController.js
│   │   ├── friendController.js
│   │   └── transferController.js
│   ├── routes/
│   │   ├── authRoutes.js
│   │   ├── friendRoutes.js
│   │   ├── roomRoutes.js
│   │   └── transferRoutes.js
│   ├── middlewares/
│   │   ├── authMiddleware.js
│   │   ├── decryptAuthPayload.js
│   │   ├── validateRequest.js
│   │   └── errorMiddleware.js
│   ├── validators/
│   │   ├── authValidator.js
│   │   ├── friendValidator.js
│   │   └── transferValidator.js
│   └── sockets/
│       └── signalingHandler.js
└── client/
    ├── .env.example
    ├── package.json
    ├── vite.config.js
    ├── index.html
    ├── public/
    │   ├── favicon.svg
    │   ├── robots.txt
    │   └── site.webmanifest
    └── src/
        ├── main.jsx
        ├── App.jsx
        ├── index.css
        ├── context/
        │   ├── AuthContext.jsx
        │   └── TransferContext.jsx
        ├── services/
        │   ├── api.js
        │   └── socket.js
        ├── workers/
        │   ├── opfsWorker.js
        │   └── transferWorker.js
        ├── utils/
        │   ├── crypto.js
        │   ├── fileChunker.js
        │   ├── opfsClient.js
        │   ├── webrtc.js
        │   └── workerClient.js
        ├── components/
        │   ├── Navbar.jsx
        │   ├── FriendsPanel.jsx
        │   ├── RoomHeaderCard.jsx
        │   ├── RoomTransferWorkspace.jsx
        │   ├── FileDropzone.jsx
        │   ├── QrShareModal.jsx
        │   ├── QrScanner.jsx
        │   ├── AcceptPrompt.jsx
        │   └── TransferProgress.jsx
        └── pages/
            ├── AuthPage.jsx
            ├── DashboardPage.jsx
            ├── RoomPage.jsx
            └── ReceivePage.jsx
```

---

## Environment Variables

### `server/.env` (copy from `server/.env.example`)
```env
NODE_ENV=development
PORT=5000
MONGO_URI=mongodb+srv://<db-user>:<db-password>@<cluster>.mongodb.net/drift-drop?retryWrites=true&w=majority
JWT_SECRET=<random-32-plus-character-secret>
JWT_EXPIRES_IN=2h
CLIENT_URL=http://localhost:5173
GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
REQUIRE_EMAIL_VERIFICATION=true
EMAIL_FROM=Drift Drop <your-verified-email@gmail.com>
BREVO_API_KEY=xkeysib-your-brevo-api-key
# Optional alternatives (used only if BREVO_API_KEY is unset):
# RESEND_API_KEY=re_your_resend_api_key
# SMTP_HOST=smtp.gmail.com
# SMTP_PORT=587
# SMTP_SECURE=false
# SMTP_USER=your-email@gmail.com
# SMTP_PASS=your16charapppassword
STUN_URLS=stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302
# Optional server-side TURN relay (UDP-first):
# TURN_URLS=turn:your-relay:3478?transport=udp,turn:your-relay:3478?transport=tcp,turns:your-relay:443?transport=tcp
# TURN_USERNAME=your-turn-username
# TURN_CREDENTIAL=your-turn-password
# TURN_STATIC_AUTH_SECRET=optional-coturn-hmac-secret
```

### `client/.env` (copy from `client/.env.example`)
```env
VITE_API_URL=http://localhost:5000/api
VITE_SOCKET_URL=http://localhost:5000
VITE_GOOGLE_CLIENT_ID=your-client-id.apps.googleusercontent.com
VITE_STUN_URL=stun:stun.l.google.com:19302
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

5. Open `http://localhost:5173` in two browser windows (normal + incognito with two accounts) to test end-to-end encrypted bidirectional P2P transfers.
6. Health check endpoint: `GET http://localhost:5000/api/health`.

### Troubleshooting Notes
- **Google Sign-In Popup Blocked / Origin Error:** Ensure `VITE_GOOGLE_CLIENT_ID` (frontend) and `GOOGLE_CLIENT_ID` (backend) match your Google Cloud Web OAuth Client ID, add your frontend origin (`http://localhost:5173` / production URL) to Authorized JavaScript Origins in Google Cloud Console, and verify Helmet sets `crossOriginOpenerPolicy: 'same-origin-allow-popups'`.
- **Relayed vs Direct Speeds:** Check the route badge (`Direct LAN`, `Direct Internet`, or `Relayed`) inside the room header / progress card to see whether peers connected directly or traversed a TURN relay.
- **File Integrity Verification Mismatch:** Ensure both peers are running the latest build so binary packets include the 4-byte `packetIndex` header and respect the peer's SCTP `maxMessageSize`.
- **Camera QR Scanner / Web Crypto:** Camera scanning and `window.crypto.subtle` require `https://` in production (or `http://localhost` in local dev). Use the Room Code or encrypted share link paste box if testing without HTTPS on a LAN IP.

---

## Cloud Deployment Checklist

### 1. Backend on Render or Railway
1. Create a Web Service pointing to `server/` (`Build: npm install`, `Start: npm start`).
2. Set `NODE_ENV=production`, `MONGO_URI`, `JWT_SECRET`, `JWT_EXPIRES_IN=2h`, `CLIENT_URL=https://<your-frontend-domain>`, `GOOGLE_CLIENT_ID`, `REQUIRE_EMAIL_VERIFICATION=true`, `EMAIL_FROM` (verified sender address — no fallback), and `BREVO_API_KEY` (or `RESEND_API_KEY` / `SMTP_*`).
3. Set Health Check Path to `/api/health`.

### 2. Frontend on Vercel or Netlify (or Render/Railway Static)
1. Set Root Directory to `client`, Build Command `npm run build`, Output Directory `dist` (or `npm start` using `serve -s dist -l $PORT`).
2. Add SPA rewrite rule (`/* -> /index.html`) so `/receive/:sessionId` routes load directly.
3. Configure `VITE_API_URL` (must end with `/api`), `VITE_SOCKET_URL` (root domain without `/api`), `VITE_GOOGLE_CLIENT_ID`, and `VITE_STUN_URL`.

### 3. Optional Self-Hosted TURN (`coturn`) for Symmetric NAT / 4G / 5G
Deploy `coturn` on an Ubuntu VPS with UDP/TCP port `3478` and relay ports `49152-65535` open, then configure `TURN_URLS` (UDP-first), plus `TURN_USERNAME`/`TURN_CREDENTIAL` or `TURN_STATIC_AUTH_SECRET` on `server/` so relay credentials never enter the client bundle.
