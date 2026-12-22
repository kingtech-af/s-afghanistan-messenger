# S+ — Backend Server

**Privacy Policy:** https://s-afghanistan-messenger.onrender.com/privacy

Production-ready backend for the Afghanistan-only messaging app **S**:
email accounts with profiles/presence, text + image + voice messages,
groups, read receipts, typing indicators, blocking, and WebRTC voice/video
**signaling** over WebSocket. Designed for **zero cost** deployment on free
hosting, with optional free external persistence (Upstash Redis REST) for
hosts whose disk is ephemeral (e.g. Render free).

## Stack — and why

| Choice | Reason |
|---|---|
| **Node.js ≥ 18, zero npm dependencies** | Nothing to install = deploys anywhere in seconds, no supply-chain risk, tiny Docker image, no `node_modules` to break on a free host. |
| Hand-rolled WebSocket (`src/ws.js`, RFC 6455) | Avoids the `ws` dependency. Supports text frames, fragmentation, ping/pong, close, client masking, 256 KB max payload (plenty for SDP). |
| JSON store with **atomic writes** (`src/store.js`) | Write-temp → fsync → rename, serialized write queue. One file to back up. Optionally mirrored as one JSON snapshot to **Upstash Redis REST** (free tier, plain `fetch`, still zero deps) so data survives ephemeral-disk hosts. Fine for a single instance at small scale; see limits below. |
| `node:crypto` **scrypt** password hashing | Salted, memory-hard (N=16384, r=8, p=1), constant-time compare. No bcrypt dependency needed. |
| Random 256-bit session tokens, stored **hashed** (SHA-256) with expiry | A leaked data file does not leak usable tokens or passwords. |

Security built in: rate limiting on register/login (default 60 attempts/IP/15 min),
input validation (email format, password ≥ 8, province required, text ≤ 4000 chars,
image ≤ 300 KB / voice ≤ 200 KB decoded with a MIME allowlist),
600 KB request-body cap, CORS, `{error:"..."}` JSON error shape everywhere,
graceful shutdown on SIGTERM/SIGINT (flushes data, closes sockets).

> **Honest privacy note:** messages (including base64 image/voice media) are
> stored unencrypted in the data file / Upstash snapshot (this is *not*
> end-to-end encrypted). Passwords and tokens are hashed. Whoever controls
> the server (or the Upstash account) can read messages. Keep the data file
> and tokens private, use HTTPS/WSS in production (free hosts provide it),
> and back it up.
>
> **Presence privacy tradeoff:** online/lastSeen changes are broadcast to
> *all* connected users (small-scale simplification), so every connected
> user can see when anyone comes/goes online. Restrict this to
> contacts/group-mates before scaling or if that visibility is unwanted.
>
> **Blocking in groups:** a blocked pair can never be *added* to a group
> together (checked pairwise on create/add). But if two existing group
> members block each other afterwards, their group messages remain visible
> to each other — blocking stops DMs, calls/signaling, search results and
> group adds, not existing group history. Leaving the group is the remedy.

## Run locally

```bash
cd s-messenger-server
npm start            # http://localhost:3000  (no npm install needed!)
curl http://localhost:3000/health        # {"ok":true}
npm test             # 21 end-to-end tests against real started servers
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
| `UPSTASH_REDIS_REST_URL` | — | Upstash Redis REST URL; with the token below, enables external persistence (see below) |
| `UPSTASH_REDIS_REST_TOKEN` | — | Upstash Redis REST token (secret — set in host dashboard, never commit) |
| `UPSTASH_REDIS_KEY` | `s-messenger:db` | Redis key holding the whole-DB JSON snapshot |
| `TURN_URL` | — | e.g. `turn:host:3478`; if set, appended to `GET /api/ice` |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | — | TURN credentials served by `GET /api/ice` (any authed user can read them — use a dedicated, rotatable TURN user) |
| `EMAIL_WEBHOOK_URL` + `EMAIL_WEBHOOK_SECRET` | — | Enables email verification via a generic webhook (first priority): POSTs JSON `{to,subject,text,secret}` to the URL; the receiver must check `secret` and deliver the email. Use HTTPS |
| `BREVO_API_KEY` + `EMAIL_FROM` | — | Enables email verification via Brevo HTTPS API (preferred on Render free tier, which blocks outbound SMTP ports; `EMAIL_FROM` must be a Brevo-verified sender) |
| `RESEND_API_KEY` + `EMAIL_FROM` | — | Enables email verification at signup via Resend HTTPS API (free tier Dec 2026: 3,000/month, max 100/day) |
| `SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASS` + `EMAIL_FROM` | — | Enables email verification via SMTP instead / as fallback (e.g. Gmail App Password, `smtp.gmail.com:465`, ~500 recipients/day free; blocked on Render free tier) |
| `EMAIL_VERIFICATION` | auto | `off` force-disables verification; without any provider it is disabled automatically and signup returns a token as before |
| `EMAIL_CODE_TTL_MIN` / `EMAIL_RESEND_COOLDOWN_SEC` | `10` / `60` | Verification-code lifetime and resend cooldown |

See `.env.example`.

### Email verification at signup (free setup)

Verification turns on **only** when an email provider is configured;
deploying this code without one changes nothing (signup returns a token
immediately, existing accounts are treated as verified). When enabled,
new accounts get a 6-digit code by email (hashed at rest, 10-minute
expiry, max 5 attempts, 60-second resend cooldown) and cannot log in,
be searched, or use the API/WebSocket until `POST /api/verify-email`
succeeds.

**Option A — Generic webhook (first priority when set):** set
`EMAIL_WEBHOOK_URL=https://your-relay.example/send` and
`EMAIL_WEBHOOK_SECRET=<long random secret>` in the host dashboard.
For each verification email the server POSTs JSON
`{to, subject, text, secret}` to that URL (15s timeout); your receiver
must reject requests whose `secret` does not match and deliver the
message. If the webhook fails, Brevo/Resend/SMTP are tried next when
configured. Use HTTPS so the secret and code stay encrypted.

**Option B — Brevo HTTPS API (recommended on Render free tier):**
Render's free tier blocks outbound SMTP ports, so SMTP sending times
out there; the HTTPS API works. In Brevo: verify a sender
(Senders & IPs), create an API key (SMTP & API → API Keys, `xkeysib-…`),
then set `BREVO_API_KEY=<key>` and
`EMAIL_FROM=S+ <verified-sender@example.com>` in the host dashboard.
Existing `SMTP_*` vars can stay as fallback.

**Option C — Resend:** free tier (Dec 2026) is 3,000
emails/month, max 100/day. Sign up free at resend.com, create an API
key, verify a sending domain you own (DNS records Resend shows), then
set `RESEND_API_KEY` and `EMAIL_FROM=S+ <noreply@your-domain>` in the
host dashboard. Note: without a verified domain, Resend's
`onboarding@resend.dev` sender only delivers to your own account email —
good for testing, not public signup.

**Option D — Gmail SMTP (no domain needed; not on Render free):** turn on 2-Step
Verification, create an App Password
(myaccount.google.com/apppasswords), then set `SMTP_HOST=smtp.gmail.com`,
`SMTP_PORT=465`, `SMTP_USER=you@gmail.com`, `SMTP_PASS=<app password>`,
`EMAIL_FROM=S+ <you@gmail.com>`. Free Gmail allows ~500 recipients/day;
the sender address shown is your Gmail address, and heavy use can get
the mailbox temporarily locked — fine for launch, migrate to Resend
with a domain as you grow.

## API contract

All errors: `{ "error": "..." }` with a proper HTTP status.
Auth: `Authorization: Bearer <token>`.

| Method & path | Body / query | Success | Errors |
|---|---|---|---|
| `GET /health` | — | `{ok:true}` | — |
| `POST /api/register` | `{email,password,province,displayName?}` | `201 {token,user}`, or with email verification enabled `201 {needsVerification:true,email,emailSent}` (no token until verified) | `400` invalid, `409` email exists, `429` rate limit |
| `POST /api/verify-email` | `{email,code}` 6-digit code from email | `200 {token,user}` | `400 {errorCode:INVALID_CODE,messageFa}` wrong/expired/too many attempts (max 5) |
| `POST /api/resend-code` | `{email}` | `200 {ok:true}` always (generic, no account enumeration; 60s cooldown) | `429` rate limit |
| `POST /api/login` | `{email,password}` | `{token,user}` | `401` bad credentials, `403 {errorCode:EMAIL_NOT_VERIFIED,needsVerification:true,messageFa}` unverified account |
| `GET /api/me` | auth | `{user}` | `401` |
| `POST /api/profile` | auth `{displayName?,province?}` (≥1 field) | `{user}` | `400` invalid/empty |
| `GET /api/users/search?q=` | auth, substring of email OR displayName, case-insensitive | `{users:[...]}` max 20, excludes self + blocked (either direction) | `400` no `q`/`email` |
| `GET /api/users/search?email=` | auth, exact email (backward compat) | `{user}` | `404` |
| `GET /api/ice` | auth | `{iceServers:[STUN, STUN, TURN?]}` — TURN entry only if `TURN_URL` set | `401` |
| `POST /api/messages` | auth, exactly one of `{toEmail}` / `{groupId}`, plus `{kind:'text'\|'image'\|'voice', text?, mediaBase64?, mediaMime?, durationSec?}` (`kind` defaults to `text`) | `201 {message}` | `403` blocked / not a group member, `404` unknown user/group, `400` invalid, `413` media too large |
| `GET /api/messages?with=<email>` or `?group=<id>` | auth (group: members only) | `{messages:[...]}` chronological, last 200 | `400` missing/both params, `403` non-member, `404` unknown group |
| `POST /api/messages/read` | auth, exactly one of `{withEmail}` / `{groupId}` | `{ok:true,updated}` + WS `read` push | `400`, `403` non-member, `404` unknown group |
| `DELETE /api/messages/:id` | auth, sender only | `{ok:true,message}` tombstone + WS `message-deleted` push | `403` not sender, `404` |
| `POST /api/groups` | auth `{name, memberEmails[]}` (creator = admin; members must exist; max 100 incl. creator) | `201 {group}` | `400` invalid/too large, `403` a blocked pair, `404` unknown member |
| `GET /api/groups` | auth | `{groups:[...]}` my groups | `401` |
| `POST /api/groups/:id/members` | auth (admin only) `{email}` | `{group}` (idempotent if already a member) | `403` non-admin / blocked pair, `404`, `400` group full |
| `POST /api/groups/:id/leave` | auth (member) | `{ok:true,group}` (`group:null` if it became empty and was deleted; admin is handed to the next member) | `403` non-member, `404` |
| `POST /api/block` | auth `{email}` | `{ok:true}` | `404` unknown, `400` self |
| `POST /api/unblock` | auth `{email}` | `{ok:true}` | `404` unknown |
| `DELETE /api/account` | auth | `{ok:true}` — deletes user, DMs, blocks, sessions; leaves all groups (admin handed over, empty groups deleted); own group messages tombstoned | `401` |

`user` = `{id,email,province,displayName,online,lastSeen}` (`displayName`
defaults to the email prefix; `lastSeen` is epoch ms or `null`; `online`
reflects a live WebSocket; any authed request refreshes `lastSeen`).

`message` = `{id,fromEmail,toEmail,groupId,kind,text,mediaBase64,mediaMime,
durationSec,ts,readBy,deleted}` — exactly one of `toEmail`/`groupId` is
non-null; `readBy` starts as `[senderEmail]`; a deleted message is a
tombstone (`deleted:true, text:'', mediaBase64:null`) so clients can render
"message deleted" in place. Media limits (decoded): image ≤ 300 KB
(`image/jpeg|png|webp`), voice ≤ 200 KB (`audio/mp4|mpeg|ogg|aac`);
`text` ≤ 4000 chars (caption for image/voice); request body ≤ 600 KB.

`group` = `{id,name,adminEmail,members,memberEmails,memberUsers,createdAt}`
(`members` and `memberEmails` are the same email list; `memberUsers` is the
same people as `user` objects).

### WebSocket — `GET /ws?token=<token>`

| Direction | Message |
|---|---|
| client → server | `{type:"signal", toEmail, data}` — WebRTC offer/answer/ICE (any JSON `data`) |
| server → recipient | `{type:"signal", fromEmail, data}` |
| server → recipient(s) | `{type:"message", message:{...}}` — pushed live on new DM (to recipient) or group message (to all other members) |
| client → server | `{type:"typing", toEmail}` or `{type:"typing", groupId}` |
| server → recipient(s) | `{type:"typing", fromEmail, toEmail, groupId}` (one of `toEmail`/`groupId` is `null`; ephemeral, dropped if offline) |
| server → recipient(s) | `{type:"read", byEmail, withEmail, groupId}` — read receipt (DM: to the other party; group: to other members) |
| server → recipient(s) | `{type:"message-deleted", id, fromEmail, toEmail, groupId, message}` |
| server → all connected | `{type:"presence", email, online, lastSeen}` on connect/disconnect transitions; a newly connected socket also gets a snapshot of who else is online (see privacy tradeoff above) |
| server → member(s) | `{type:"group-updated", group}` on group create/add/leave/account-delete |
| client → server | `{type:"ping"}` → server replies `{type:"pong"}` |
| server → client | `{type:"error", error:"..."}` — e.g. recipient offline / blocked / not a group member |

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
4. Environment: no variables needed for a demo (`PORT` is injected).
   **For real users, add the two Upstash variables** (next section) so
   accounts/messages survive restarts. Optionally `TOKEN_TTL_DAYS=30`.
5. Deploy. Your API is at `https://<name>.onrender.com`, WebSocket at
   `wss://<name>.onrender.com/ws?token=...` (TLS included).

**Limits:** the free service **sleeps after ~15 minutes idle** (first request
then takes up to ~a minute to wake — calls/messages will feel broken during
wake-up), the **filesystem is ephemeral: every restart/redeploy wipes
`DATA_FILE`**, ~750 free hours/month, and limited bandwidth/CPU/RAM. Without
external persistence that means all accounts/messages are lost on restart —
demo only. With Upstash (below) data survives; sleep/wake and bandwidth
limits remain.

#### Persistence on Render free: Upstash Redis (free, built in)

The server already supports this — no code change, just two env vars:

1. Sign up free at **upstash.com** (GitHub/Google login; no card for the
   free tier at time of writing — re-check current terms).
2. **Create Database** → Redis → free plan → pick a region near your users /
   near Render's region. Name it e.g. `s-messenger`.
3. On the database page, copy the **REST URL** (`https://....upstash.io`)
   and **REST TOKEN** (under "REST API").
4. In Render → your service → **Environment**, add
   `UPSTASH_REDIS_REST_URL` = that URL and
   `UPSTASH_REDIS_REST_TOKEN` = that token. Save (triggers redeploy).
5. Check the deploy log: `persistence: remote` (or `remote-seeded` on the
   very first boot). Register a user, redeploy/restart, log in again to
   confirm it survived.

How it works: on boot the whole DB is loaded from one Redis key
(`s-messenger:db`, override with `UPSTASH_REDIS_KEY`); every save `SET`s the
full JSON snapshot back (the local file is still written as a cache). If
Upstash is configured but unreachable at boot, the server **exits instead of
serving an empty DB** (Render will restart it) so it can never overwrite
real data with an empty snapshot. Honest limits: one snapshot value means
every message/profile/group change rewrites the entire DB (base64 media
included) and costs one REST command — presence/`lastSeen` writes are
throttled to at most one save per 15 s for this reason. Watch the Upstash
free-tier command/storage quotas as usage grows; this is a small-scale
bridge, not a real database. Never commit the token or share it — it is
full read/write access to all accounts and messages.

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

- **STUN** is free and enough for some networks. The app should fetch
  `GET /api/ice` (authed) instead of hard-coding: it returns two Google
  STUN servers plus a TURN entry when `TURN_URL` (+ `TURN_USERNAME` /
  `TURN_CREDENTIAL`) env vars are set on the server — so TURN can be added
  or rotated without an app update.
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
  file. Fixed for data survival by the built-in **Upstash Redis REST**
  snapshot mode (free signup + 2 env vars, see Option A) — at the cost of
  whole-DB snapshot rewrites and free-tier command/storage quotas. A VM
  (Option B) still avoids sleep and quotas entirely.
- **Single instance only:** JSON snapshot + in-memory socket registry mean
  one process. Do not run 2+ replicas against the same data file/Upstash
  key (last writer wins, presence/typing are per-process). Scaling path
  later: Postgres + Redis pub/sub, or `node:sqlite` for a single bigger VM.
- **Media is inline base64** in messages and in the DB snapshot (image
  ≤ 300 KB, voice ≤ 200 KB decoded): simple and low-data for clients, but
  history fetches re-send media and the snapshot grows with every photo.
  A real object store is the eventual fix if media volume grows.
- **Bandwidth/CPU:** free tiers cap both; text messaging is tiny, TURN
  video relay is the real consumer.
- **No SLA:** free hosts can change terms, reclaim idle resources, or
  suspend accounts. Keep an off-box backup of `db.json` and this code in git.

## Tests

```bash
npm test
```

21 end-to-end tests (`test/api.test.js`, Node's built-in test runner, fetch,
and WebSocket client — still zero dependencies) start real server processes
on random ports with temp data files and cover: health, register ×2
(displayName default, online/lastSeen), duplicate register `409`, validation
`400`s, wrong-password `401`, login, `/api/me`, exact-email search + `404`,
send/fetch DM messages (full message shape, chronological), block → `403`
both ways, unblock, WebSocket ping/pong + signal relay both ways + live
message push, bad-token WS rejection, profile update, `q` search by
name/email (case-insensitive, excludes self + blocked), group
create/list/message-push/member-only access, presence connect/disconnect
broadcast, typing relay (DM + group), read receipts (DM + group), delete
message (sender-only, tombstone, push), image/voice messages incl. MIME
validation and 300 KB/200 KB limits (`413`, at-limit accepted), group
admin-only add / leave / blocked-cannot-be-added / admin handover,
`/api/ice` STUN (+ TURN via env), backward-compatible load of a pre-upgrade
`db.json`, Upstash REST persistence across a restart with a fresh local
file (mocked Upstash endpoint), and delete account → login fails, DMs gone,
group memberships removed and group messages tombstoned.

## Project layout

```
src/server.js   HTTP API, auth, rate limiting, WS routing, graceful shutdown
src/ws.js       hand-rolled RFC 6455 WebSocket server
src/store.js    JSON store, atomic writes, optional Upstash REST snapshot
test/api.test.js end-to-end tests
Dockerfile      node:24-alpine, non-root, /data volume, healthcheck
.env.example    configuration template
```
