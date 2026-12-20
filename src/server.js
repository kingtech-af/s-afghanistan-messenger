'use strict';
/**
 * S / پیام‌رسان افغانستان — backend server.
 * Zero npm dependencies: node:http + node:crypto (scrypt) + hand-rolled
 * WebSocket (src/ws.js) + JSON file store with atomic writes (src/store.js).
 *
 * Config (env): PORT (default 3000), DATA_FILE (default ./data/db.json),
 * TOKEN_TTL_DAYS (default 30). Optional: HOST, AUTH_RATE_LIMIT (per 15 min/IP).
 */
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { Store } = require('./store');
const { handleUpgrade } = require('./ws');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'db.json');
const TOKEN_TTL_MS = (parseFloat(process.env.TOKEN_TTL_DAYS || '30') || 30) * 24 * 60 * 60 * 1000;
const AUTH_RATE_LIMIT = parseInt(process.env.AUTH_RATE_LIMIT || '60', 10); // per IP per 15 min
const BODY_LIMIT = 64 * 1024;
const TEXT_LIMIT = 4000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const store = new Store(DATA_FILE);
store.load();

/* ---------------- helpers ---------------- */

const normEmail = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
const publicUser = (u) => ({ id: u.id, email: u.email, province: u.province });
const findUser = (email) => store.data.users.find((u) => u.email === email);
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');

function hashPassword(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) reject(err);
      else resolve(`${salt.toString('hex')}:${key.toString('hex')}`);
    });
  });
}

function verifyPassword(password, stored) {
  return new Promise((resolve) => {
    const [saltHex, keyHex] = String(stored || '').split(':');
    if (!saltHex || !keyHex) return resolve(false);
    crypto.scrypt(password, Buffer.from(saltHex, 'hex'), 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
      if (err) return resolve(false);
      const expected = Buffer.from(keyHex, 'hex');
      resolve(expected.length === key.length && crypto.timingSafeEqual(expected, key));
    });
  });
}

async function issueToken(user) {
  const token = crypto.randomBytes(32).toString('base64url');
  store.data.sessions.push({ tokenHash: tokenHash(token), userId: user.id, expiresAt: Date.now() + TOKEN_TTL_MS });
  await store.save();
  return token;
}

function userForToken(token) {
  if (!token) return null;
  const h = tokenHash(token);
  const session = store.data.sessions.find((s) => s.tokenHash === h);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    store.data.sessions = store.data.sessions.filter((s) => s !== session);
    store.save().catch(() => {});
    return null;
  }
  return store.data.users.find((u) => u.id === session.userId) || null;
}

const isBlocked = (a, b) =>
  store.data.blocks.some(
    (x) => (x.blockerEmail === a && x.blockedEmail === b) || (x.blockerEmail === b && x.blockedEmail === a)
  );

/* ---------------- rate limiting (auth endpoints, per IP) ---------------- */
const authHits = new Map(); // ip -> [timestamps]
function rateLimited(ip) {
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const hits = (authHits.get(ip) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  authHits.set(ip, hits);
  if (authHits.size > 10000) authHits.clear(); // crude memory guard
  return hits.length > AUTH_RATE_LIMIT;
}

/* ---------------- WebSocket registry ---------------- */
const socketsByEmail = new Map(); // email -> Set<WSConnection>
function pushTo(email, obj) {
  const set = socketsByEmail.get(email);
  if (!set || set.size === 0) return false;
  let delivered = false;
  for (const conn of set) delivered = conn.send(obj) || delivered;
  return delivered;
}

/* ---------------- HTTP plumbing ---------------- */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
const fail = (res, status, error) => sendJson(res, status, { error });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function authUser(req) {
  const header = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  return m ? userForToken(m[1].trim()) : null;
}

/* ---------------- routes ---------------- */

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;

  if (req.method === 'OPTIONS') return sendJson(res, 204, {});
  if (route === 'GET /health') return sendJson(res, 200, { ok: true });
  if (route === 'GET /') return sendJson(res, 200, { ok: true, service: 'S / پیام‌رسان افغانستان' });

  // --- auth endpoints (rate limited) ---
  if (route === 'POST /api/register' || route === 'POST /api/login') {
    const ip = req.socket.remoteAddress || 'unknown';
    if (rateLimited(ip)) return fail(res, 429, 'Too many attempts, try again later');
    const body = await readBody(req);
    const email = normEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';

    if (route === 'POST /api/register') {
      const province = typeof body.province === 'string' ? body.province.trim() : '';
      if (!EMAIL_RE.test(email) || email.length > 254) return fail(res, 400, 'Invalid email');
      if (password.length < 8 || password.length > 128) return fail(res, 400, 'Password must be at least 8 characters');
      if (!province || province.length > 64) return fail(res, 400, 'Province is required');
      if (findUser(email)) return fail(res, 409, 'Email already registered');
      const user = {
        id: crypto.randomUUID(), email, province,
        passwordHash: await hashPassword(password), createdAt: Date.now(),
      };
      store.data.users.push(user);
      const token = await issueToken(user);
      return sendJson(res, 201, { token, user: publicUser(user) });
    }

    // login
    const user = findUser(email);
    // Verify against a dummy hash when user is absent to avoid timing leaks.
    const ok = user
      ? await verifyPassword(password, user.passwordHash)
      : await verifyPassword(password, `${'00'.repeat(16)}:${'00'.repeat(64)}`);
    if (!user || !ok) return fail(res, 401, 'Invalid email or password');
    const token = await issueToken(user);
    return sendJson(res, 200, { token, user: publicUser(user) });
  }

  // --- everything below requires auth ---
  const me = authUser(req);
  const needsAuth = url.pathname.startsWith('/api/');
  if (needsAuth && !me) return fail(res, 401, 'Unauthorized');

  if (route === 'GET /api/me') return sendJson(res, 200, { user: publicUser(me) });

  if (route === 'GET /api/users/search') {
    const email = normEmail(url.searchParams.get('email') || '');
    if (!email) return fail(res, 400, 'email query parameter is required');
    const user = findUser(email);
    if (!user) return fail(res, 404, 'User not found');
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (route === 'POST /api/messages') {
    const body = await readBody(req);
    const toEmail = normEmail(body.toEmail);
    const text = typeof body.text === 'string' ? body.text : '';
    if (!toEmail || !text.trim()) return fail(res, 400, 'toEmail and text are required');
    if (text.length > TEXT_LIMIT) return fail(res, 400, `Text too long (max ${TEXT_LIMIT} characters)`);
    if (!findUser(toEmail)) return fail(res, 404, 'User not found');
    if (isBlocked(me.email, toEmail)) return fail(res, 403, 'Messaging is blocked between these users');
    const message = {
      id: crypto.randomUUID(), fromEmail: me.email, toEmail, text, ts: Date.now(),
    };
    store.data.messages.push(message);
    await store.save();
    pushTo(toEmail, { type: 'message', message });
    return sendJson(res, 201, { message });
  }

  if (route === 'GET /api/messages') {
    const withEmail = normEmail(url.searchParams.get('with') || '');
    if (!withEmail) return fail(res, 400, 'with query parameter is required');
    const messages = store.data.messages
      .filter(
        (m) =>
          (m.fromEmail === me.email && m.toEmail === withEmail) ||
          (m.fromEmail === withEmail && m.toEmail === me.email)
      )
      .sort((a, b) => a.ts - b.ts);
    return sendJson(res, 200, { messages });
  }

  if (route === 'POST /api/block' || route === 'POST /api/unblock') {
    const body = await readBody(req);
    const email = normEmail(body.email);
    if (!email) return fail(res, 400, 'email is required');
    if (email === me.email) return fail(res, 400, 'You cannot block yourself');
    if (!findUser(email)) return fail(res, 404, 'User not found');
    if (route === 'POST /api/block') {
      if (!store.data.blocks.some((b) => b.blockerEmail === me.email && b.blockedEmail === email)) {
        store.data.blocks.push({ blockerEmail: me.email, blockedEmail: email });
      }
    } else {
      store.data.blocks = store.data.blocks.filter(
        (b) => !(b.blockerEmail === me.email && b.blockedEmail === email)
      );
    }
    await store.save();
    return sendJson(res, 200, { ok: true });
  }

  if (route === 'DELETE /api/account') {
    store.data.users = store.data.users.filter((u) => u.id !== me.id);
    store.data.messages = store.data.messages.filter(
      (m) => m.fromEmail !== me.email && m.toEmail !== me.email
    );
    store.data.blocks = store.data.blocks.filter(
      (b) => b.blockerEmail !== me.email && b.blockedEmail !== me.email
    );
    store.data.sessions = store.data.sessions.filter((s) => s.userId !== me.id);
    await store.save();
    const set = socketsByEmail.get(me.email);
    if (set) for (const conn of [...set]) conn.close(1000);
    return sendJson(res, 200, { ok: true });
  }

  return fail(res, 404, 'Not found');
}

/* ---------------- server + websocket upgrade ---------------- */

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (err && err.status) return fail(res, err.status, err.message);
    console.error('[server] unhandled error', err);
    if (!res.headersSent) fail(res, 500, 'Internal server error');
  });
});
server.headersTimeout = 15000;
server.requestTimeout = 30000;

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const user = userForToken(url.searchParams.get('token') || '');
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  const conn = handleUpgrade(req, socket);
  if (!conn) return;
  if (!socketsByEmail.has(user.email)) socketsByEmail.set(user.email, new Set());
  socketsByEmail.get(user.email).add(conn);

  conn.onClose = () => {
    const set = socketsByEmail.get(user.email);
    if (set) { set.delete(conn); if (set.size === 0) socketsByEmail.delete(user.email); }
  };
  conn.onMessage = (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return conn.send({ type: 'error', error: 'Invalid JSON' }); }
    if (!msg || typeof msg.type !== 'string') return conn.send({ type: 'error', error: 'Invalid message' });
    if (msg.type === 'ping') return conn.send({ type: 'pong' });
    if (msg.type === 'signal') {
      const toEmail = normEmail(msg.toEmail);
      if (!toEmail || msg.data === undefined) return conn.send({ type: 'error', error: 'toEmail and data are required' });
      if (!findUser(toEmail)) return conn.send({ type: 'error', error: 'User not found' });
      if (isBlocked(user.email, toEmail)) return conn.send({ type: 'error', error: 'Blocked' });
      const delivered = pushTo(toEmail, { type: 'signal', fromEmail: user.email, data: msg.data });
      if (!delivered) conn.send({ type: 'error', error: 'Recipient offline' });
      return;
    }
    conn.send({ type: 'error', error: 'Unknown message type' });
  };
});

// Keep idle sockets alive through free-host proxies; reap dead ones.
const heartbeat = setInterval(() => {
  for (const set of socketsByEmail.values()) for (const conn of set) conn.ping();
}, 30000);
heartbeat.unref();

/* ---------------- boot + graceful shutdown ---------------- */

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`S messenger server listening on http://${HOST}:${PORT} (data: ${DATA_FILE})`);
  });
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down…`);
    clearInterval(heartbeat);
    for (const set of socketsByEmail.values()) for (const conn of set) conn.close(1001);
    server.close(async () => {
      await store.flush().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { server, store };
