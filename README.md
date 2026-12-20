# S / پیام‌رسان افغانستان — Backend Server

Production-ready backend for the Afghanistan-only messaging app **S**:
email accounts, text messages, blocking, and WebRTC voice/video **signaling**
over WebSocket. Designed for **zero cost** deployment on free hosting.

## Stack — and why

| Choice | Reason |
|---|---|
| **Node.js ≥ 18, zero npm dependencies** | Nothing to install = deploys anywhere in seconds, no supply-chain risk, tiny Docker image, no `node_modules` to break on a free host. |
| Hand-rolled WebSocket (`src/ws.js`, RFC 6455) | Avoids the `ws` dependency. Supports text frames, fragmentation, ping/pong, close, client masking, 256 KB max payload (plenty for SDP). |
| JSON file store with **atomic writes** (`src/store.js`) | Write-temp → fsync → rename, serialized write queue. One file to back up. Fine for a single instance with thousands of users; see limits below. |
| `node:crypto` **scrypt** password hashing | Salted, memory-hard (N=16384, r=8, p=1), constant-time compare. No bcrypt dependency needed. |
| Random 256-bit session tokens, stored **hashed** (SHA-256) with expiry | A leaked data file does not leak usable tokens or passwords. |

Security built in: rate limiting on register/login (default 60 attempts/IP/15 min),
input validation (email format, password ≥ 8, province required, text ≤ 4000 chars),
64 KB request-body cap, CORS, `{error:"..."}` JSON error shape everywhere,
graceful shutdown on SIGTERM/SIGINT (flushes data, closes sockets).

> **Honest privacy note:** messages are stored as plain text in the data file
> (this is *not* end-to-end encrypted). Passwords and tokens are hashed.
> Whoever controls the server can read messages. Keep the data file private,
> use HTTPS/WSS in production (free hosts provide it), and back it up.

## Run locally

```bash
cd s-messenger-server
npm start            # http://localhost:3000  (no npm install needed!)
curl http://localhost:3000/health        # {"ok":true}
npm test             # 12 end-to-end tests against a real started server
```

Docker:

```bash
docker build -t s-messenger .
docker run -p 3000:3000 -v s-data:/data s-messenger
```

## Configuration (environment variables)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Listen port (free hosts inject this) |
| `DATA_FILE` | `./data/db.json` | Accounts/messages file — **must be on a persistent disk** |
| `TOKEN_TTL_DAYS` | `30` | Login token lifetime |
| `AUTH_RATE_LIMIT` | `60` | Register/login attempts per IP per 15 min |
| `HOST` | `0.0.0.0` | Bind address |

See `.env.example`.

## API contract

All errors: `{ "error": "..." }` with a proper HTTP status.
Auth: `Authorization: Bearer <token>`.

| Method & path | Body / query | Success | Errors |
|---|---|---|---|
| `GET /health` | — | `{ok:true}` | — |
| `POST /api/register` | `{email,password,province}` | `201 {token,user:{id,email,province}}` | `400` invalid, `409` email exists, `429` rate limit |
| `POST /api/login` | `{email,password}` | `{token,user}` | `401` bad credentials |
| `GET /api/me` | auth | `{user}` | `401` |
| `GET /api/users/search?email=` | auth, exact email | `{user:{id,email,province}}` | `404` |
| `POST /api/messages` | auth `{toEmail,text}` | `201 {message:{id,fromEmail,toEmail,text,ts}}` (`ts` = epoch ms) | `403` blocked either way, `404` unknown user, `400` invalid/too long |
| `GET /api/messages?with=<email>` | auth | `{messages:[...]}` chronological | `400` missing param |
| `POST /api/block` | auth `{email}` | `{ok:true}` | `404` unknown, `400` self |
| `POST /api/unblock` | auth `{email}` | `{ok:true}` | `404` unknown |
| `DELETE /api/account` | auth | `{ok:true}` — deletes user, their messages, blocks, sessions | `401` |

### WebSocket — `GET /ws?token=<token>`

| Direction | Message |
|---|---|
| client → server | `{type:"signal", toEmail, data}` — WebRTC offer/answer/ICE (any JSON `data`) |
| server → recipient | `{type:"signal", fromEmail, data}` |
| server → recipient | `{type:"message", message:{...}}` — pushed live on new REST message |
| client → server | `{type:"ping"}` → server replies `{type:"pong"}` |
| server → client | `{type:"error", error:"..."}` — e.g. recipient offline / blocked |

Blocked users cannot signal each other either. Multiple devices per account
are supported (all sockets for an email receive pushes).

## Deploy for free ($0)

> ⚠️ Free tiers change often — always re-check the host's current terms
> before relying on them. Nothing here requires paying, but some hosts ask
> for a card for identity verification even on free plans.

### Option A — Render free web service (easiest, but data is NOT persistent)

1. Push this folder to a GitHub repo.
2. render.com → **New → Web Service** → connect the repo.
3. Runtime: **Node** · Build command: *(leave empty / `true`)* ·
   Start command: `npm start` · Instance type: **Free**.
4. Environment: no variables needed (`PORT` is injected). Optionally
   `TOKEN_TTL_DAYS=30`.
5. Deploy. Your API is at `https://<name>.onrender.com`, WebSocket at
   `wss://<name>.onrender.com/ws?token=...` (TLS included).

**Limits:** the free service **sleeps after ~15 minutes idle** (first request
then takes up to ~a minute to wake — calls/messages will feel broken during
wake-up), the **filesystem is ephemeral: every restart/redeploy wipes
`DATA_FILE`, i.e. all accounts and messages are lost**, ~750 free hours/month,
and limited bandwidth/CPU/RAM. Good for testing/demo only — **not** for real
users unless you add an external persistent database (which changes the
storage layer).

### Option B — Oracle Cloud Always Free VM (recommended for real $0 use)

A real always-on VM with a persistent disk — the only truly free option here
that keeps accounts/messages and never sleeps.

1. Create an Oracle Cloud account (card required for verification; Always
   Free resources are not charged) → **Compute → Instances → Create**.
2. Shape: an **Always Free-eligible** one (e.g. Ampere A1 ARM, or AMD
   micro). Image: Ubuntu 24.04. Save the SSH key.
3. Open ports: in the VCN **Security List** add ingress TCP `80`, `443`
   (and UDP/TCP `3478` + UDP `49152-65535` if you run coturn, see below).
   Also allow them in the VM firewall (`ufw` / iptables).
4. SSH in and install Node 24 (NodeSource) or Docker.
5. Copy this folder to the VM (`scp -r`), then run it as a service:

   ```ini
   # /etc/systemd/system/s-messenger.service
   [Unit]
   Description=S messenger server
   After=network.target
   [Service]
   WorkingDirectory=/opt/s-messenger-server
   ExecStart=/usr/bin/node src/server.js
   Environment=PORT=3000
   Environment=DATA_FILE=/opt/s-messenger-server/data/db.json
   Restart=always
   User=ubuntu
   [Install]
   WantedBy=multi-user.target
   ```

   ```bash
   sudo systemctl enable --now s-messenger
   ```
6. Put **Caddy** (free, automatic Let's Encrypt HTTPS) in front with a free
   domain/subdomain (e.g. DuckDNS) — Android requires HTTPS/WSS:

   ```
   yourname.duckdns.org {
       reverse_proxy localhost:3000
   }
   ```

   Caddy proxies WebSocket upgrades automatically.
7. Back up `data/db.json` regularly (e.g. cron + copy off-box). It is the
   entire database.

**Limits:** Always Free capacity in some regions is scarce ("out of host
capacity" is common — retry/other region), ARM shape availability varies,
you are responsible for OS updates/security, and Oracle can reclaim idle
Always Free instances under its idle-instance policy — keep the service
actually running/used and keep backups.

### Option C — Koyeb (if a free instance is available in your account)

1. Push to GitHub → koyeb.com → **Create Service → GitHub** (or Docker,
   using the included `Dockerfile`).
2. Port `3000`, health check path `/health`, free/nano instance if offered.
3. Deploy; use the provided `https://…koyeb.app` URL + `wss://…/ws`.

**Limits:** Koyeb's free offering has changed over time (instance size,
regions, sleep/scale-to-zero behaviour, ephemeral disk). Treat it like
Render: fine for testing, verify persistence/sleep behaviour before real
users. If no free instance is offered, use Option B.

## Voice/video calls: you also need TURN (coturn)

This server only does **signaling** (relaying WebRTC offers/answers/ICE).
The actual audio/video flows peer-to-peer. On Afghan mobile networks
(CGNAT is common), direct peer-to-peer often fails and calls will not
connect without a **TURN relay**:

- **STUN** is free and enough for some networks:
  `stun:stun.l.google.com:19302` in the app's `iceServers`.
- **TURN**: run **coturn** (free, open source) on the Oracle VM from
  Option B — it cannot run on Render/Koyeb free (needs UDP port ranges):
  ```bash
  sudo apt install coturn
  # /etc/turnserver.conf essentials:
  #   listening-port=3478
  #   min-port=49152  max-port=65535
  #   realm=yourname.duckdns.org
  #   user=suser:a-strong-password
  #   external-ip=<VM public IP>
  sudo systemctl enable --now coturn
  ```
  App `iceServers`: `{urls:"turn:yourname.duckdns.org:3478", username:"suser", credential:"..."}`.
  Use time-limited TURN credentials in production if abuse becomes a concern.
- **Bandwidth warning:** TURN relays the full call media through your VM.
  Audio ≈ 30–60 kbps each way (cheap); video can be 0.5–2 Mbps. On a free
  VM this is usually OK for small numbers of users, but watch the monthly
  egress allowance. Prefer audio-first / low-bitrate video in the app for
  low-data users.

## Free-tier limits — the honest summary

- **Sleep:** Render/Koyeb-style free services sleep when idle → slow first
  request, missed live pushes until wake. Oracle VM does not sleep.
- **Ephemeral disk:** on Render/Koyeb free, restarts wipe the JSON data
  file → **all accounts/messages lost**. Only a VM (or a paid persistent
  disk / external DB) fixes this. This is the #1 reason Option B is
  recommended for real users.
- **Single instance only:** JSON file + in-memory socket registry mean one
  process. Do not run 2+ replicas against the same data file. Scaling path
  later: Postgres + Redis pub/sub, or `node:sqlite` for a single bigger VM.
- **Bandwidth/CPU:** free tiers cap both; text messaging is tiny, TURN
  video relay is the real consumer.
- **No SLA:** free hosts can change terms, reclaim idle resources, or
  suspend accounts. Keep an off-box backup of `db.json` and this code in git.

## Tests

```bash
npm test
```

12 end-to-end tests (`test/api.test.js`, Node's built-in test runner, fetch,
and WebSocket client — still zero dependencies) start the real server on a
random port with a temp data file and cover: health, register ×2, duplicate
register `409`, validation `400`s, wrong-password `401`, login, `/api/me`,
user search + `404`, send/fetch messages (chronological), block → `403` both
ways, unblock, WebSocket ping/pong + signal relay both ways + live message
push, bad-token WS rejection, delete account → login fails and messages gone.

## Project layout

```
src/server.js   HTTP API, auth, rate limiting, WS routing, graceful shutdown
src/ws.js       hand-rolled RFC 6455 WebSocket server
src/store.js    JSON file store, atomic writes
test/api.test.js end-to-end tests
Dockerfile      node:24-alpine, non-root, /data volume, healthcheck
.env.example    configuration template
```
