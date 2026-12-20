'use strict';
/**
 * S / پیام‌رسان افغانستان — backend server.
 * Zero npm dependencies: node:http + node:crypto (scrypt) + hand-rolled
 * WebSocket (src/ws.js) + JSON store with atomic writes (src/store.js),
 * optionally mirrored to Upstash Redis REST for ephemeral-disk hosts.
 *
 * Config (env): PORT (default 3000), DATA_FILE (default ./data/db.json),
 * TOKEN_TTL_DAYS (default 30). Optional: HOST, AUTH_RATE_LIMIT (per 15 min/IP),
 * UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (+ UPSTASH_REDIS_KEY),
 * TURN_URL / TURN_USERNAME / TURN_CREDENTIAL (served by GET /api/ice).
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
const BODY_LIMIT = 600 * 1024; // fits 300KB media as base64 (~400KB) + JSON overhead
const TEXT_LIMIT = 4000;
const IMAGE_LIMIT = 300 * 1024; // decoded bytes
const VOICE_LIMIT = 200 * 1024; // decoded bytes
const GROUP_MAX_MEMBERS = 100; // including the creator/admin
const SEARCH_MAX = 20;
const MESSAGES_MAX = 200; // last N per conversation/group
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const VOICE_MIMES = new Set(['audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/aac']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const store = new Store(DATA_FILE);
let storeLoaded = false;
const storeReady = store.init().then((mode) => { storeLoaded = true; return mode; });
storeReady.catch(() => {}); // handled in handle()/boot; avoid unhandled rejection

/* ---------------- helpers ---------------- */

const normEmail = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
const emailPrefix = (email) => String(email || '').split('@')[0] || '';
const cleanStr = (v) => (typeof v === 'string' ? v.trim() : null);

function publicUser(u) {
  return {
    id: u.id,
    email: u.email,
    province: u.province,
    displayName: u.displayName || emailPrefix(u.email),
    online: Boolean(u.online),
    lastSeen: typeof u.lastSeen === 'number' ? u.lastSeen : null,
  };
}
const findUser = (email) => store.data.users.find((u) => u.email === email);
const findGroup = (id) => store.data.groups.find((g) => g.id === id);
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');

function publicGroup(g) {
  return {
    id: g.id,
    name: g.name,
    adminEmail: g.adminEmail,
    members: [...g.members], // member emails
    memberEmails: [...g.members], // alias, same list
    memberUsers: g.members.map((e) => findUser(e)).filter(Boolean).map(publicUser),
    createdAt: g.createdAt,
  };
}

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

/* Throttled persistence for presence/lastSeen churn: updating lastSeen on
 * every authed request must not mean a full DB snapshot write (and, in
 * Upstash mode, a billable REST command) per request. Real mutations
 * (messages, profile, groups...) still save immediately. */
let persistTimer = null;
function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    store.save().catch((err) => console.error('[store] throttled save failed', err));
  }, 15000);
  if (persistTimer.unref) persistTimer.unref();
}
function touchLastSeen(user) {
  user.lastSeen = Date.now();
  schedulePersist();
}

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

/* ---------------- WebSocket registry + presence ---------------- */
const socketsByEmail = new Map(); // email -> Set<WSConnection>
function pushTo(email, obj) {
  const set = socketsByEmail.get(email);
  if (!set || set.size === 0) return false;
  let delivered = false;
  for (const conn of set) delivered = conn.send(obj) || delivered;
  return delivered;
}
function pushToMany(emails, obj, exceptEmail) {
  for (const email of emails) {
    if (email !== exceptEmail) pushTo(email, obj);
  }
}
/* Presence is broadcast to ALL connected users (small-scale simplification).
 * Privacy tradeoff: every connected user learns when anyone comes/goes
 * online. Documented in README; restrict to contacts/groups if scale or
 * privacy needs grow. */
function broadcast(obj) {
  for (const email of socketsByEmail.keys()) pushTo(email, obj);
}
function broadcastPresence(user) {
  broadcast({
    type: 'presence',
    email: user.email,
    online: Boolean(user.online),
    lastSeen: typeof user.lastSeen === 'number' ? user.lastSeen : null,
  });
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

/** Validate/normalize media payload. Returns {mediaBase64, mediaMime} or {error, status}. */
function parseMedia(kind, body) {
  let mediaBase64 = typeof body.mediaBase64 === 'string' ? body.mediaBase64.trim() : '';
  let mediaMime = cleanStr(body.mediaMime) || '';
  mediaMime = mediaMime.toLowerCase();
  // Tolerate a data: URL even though the contract is raw base64 + mediaMime.
  const dataUrl = /^data:([^;,]+);base64,(.*)$/s.exec(mediaBase64);
  if (dataUrl) {
    if (!mediaMime) mediaMime = dataUrl[1].toLowerCase();
    mediaBase64 = dataUrl[2];
  }
  mediaBase64 = mediaBase64.replace(/\s+/g, '');
  if (!mediaBase64) return { error: 'mediaBase64 is required for image/voice messages', status: 400 };
  const allowed = kind === 'image' ? IMAGE_MIMES : VOICE_MIMES;
  if (!allowed.has(mediaMime)) {
    return { error: `Invalid mediaMime for ${kind} (allowed: ${[...allowed].join(', ')})`, status: 400 };
  }
  if (!BASE64_RE.test(mediaBase64) || mediaBase64.length % 4 === 1) {
    return { error: 'mediaBase64 is not valid base64', status: 400 };
  }
  const decoded = Buffer.from(mediaBase64, 'base64').length;
  const limit = kind === 'image' ? IMAGE_LIMIT : VOICE_LIMIT;
  if (decoded > limit) {
    return { error: `${kind} too large (max ${Math.floor(limit / 1024)}KB decoded)`, status: 413 };
  }
  if (decoded === 0) return { error: 'mediaBase64 is empty', status: 400 };
  return { mediaBase64, mediaMime };
}

/* ---------------- routes ---------------- */

async function handle(req, res) {
  await storeReady; // no-op after boot; rejects -> 500 if remote load failed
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
      let displayName = emailPrefix(email);
      if (body.displayName !== undefined) {
        const dn = cleanStr(body.displayName);
        if (dn === null || dn.length > 64) return fail(res, 400, 'Invalid displayName');
        if (dn) displayName = dn;
      }
      if (!EMAIL_RE.test(email) || email.length > 254) return fail(res, 400, 'Invalid email');
      if (password.length < 8 || password.length > 128) return fail(res, 400, 'Password must be at least 8 characters');
      if (!province || province.length > 64) return fail(res, 400, 'Province is required');
      if (findUser(email)) return fail(res, 409, 'Email already registered');
      const user = {
        id: crypto.randomUUID(), email, province, displayName,
        online: false, lastSeen: Date.now(),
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
    user.lastSeen = Date.now(); // persisted by issueToken's save
    const token = await issueToken(user);
    return sendJson(res, 200, { token, user: publicUser(user) });
  }

  // --- everything below requires auth ---
  const me = authUser(req);
  const needsAuth = url.pathname.startsWith('/api/');
  if (needsAuth && !me) return fail(res, 401, 'Unauthorized');
  if (me) touchLastSeen(me); // presence: any authed request counts as seen

  if (route === 'GET /api/me') return sendJson(res, 200, { user: publicUser(me) });

  if (route === 'POST /api/profile') {
    const body = await readBody(req);
    let changed = false;
    if (body.displayName !== undefined) {
      const dn = cleanStr(body.displayName);
      if (!dn || dn.length > 64) return fail(res, 400, 'Invalid displayName');
      me.displayName = dn;
      changed = true;
    }
    if (body.province !== undefined) {
      const province = cleanStr(body.province);
      if (!province || province.length > 64) return fail(res, 400, 'Invalid province');
      me.province = province;
      changed = true;
    }
    if (!changed) return fail(res, 400, 'displayName or province is required');
    await store.save();
    return sendJson(res, 200, { user: publicUser(me) });
  }

  if (route === 'GET /api/users/search') {
    const q = url.searchParams.get('q');
    if (q !== null) {
      const needle = q.trim().toLowerCase();
      if (!needle) return sendJson(res, 200, { users: [] });
      const users = store.data.users
        .filter((u) => u.email !== me.email && !isBlocked(me.email, u.email))
        .filter((u) =>
          u.email.toLowerCase().includes(needle) ||
          (u.displayName || '').toLowerCase().includes(needle))
        .sort((a, b) => {
          const rank = (u) =>
            u.email === needle ? 0
            : u.email.startsWith(needle) || (u.displayName || '').toLowerCase().startsWith(needle) ? 1
            : 2;
          return rank(a) - rank(b) || a.email.localeCompare(b.email);
        })
        .slice(0, SEARCH_MAX)
        .map(publicUser);
      return sendJson(res, 200, { users });
    }
    // Backward compat: exact-email lookup returning {user}.
    const email = normEmail(url.searchParams.get('email') || '');
    if (!email) return fail(res, 400, 'q or email query parameter is required');
    const user = findUser(email);
    if (!user) return fail(res, 404, 'User not found');
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (route === 'GET /api/ice') {
    const iceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ];
    if (process.env.TURN_URL) {
      const turn = { urls: process.env.TURN_URL };
      if (process.env.TURN_USERNAME) turn.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) turn.credential = process.env.TURN_CREDENTIAL;
      iceServers.push(turn);
    }
    return sendJson(res, 200, { iceServers });
  }

  /* ----- groups ----- */

  if (route === 'POST /api/groups') {
    const body = await readBody(req);
    const name = cleanStr(body.name);
    if (!name || name.length > 80) return fail(res, 400, 'Group name is required (max 80 characters)');
    const rawMembers = body.memberEmails === undefined ? [] : body.memberEmails;
    if (!Array.isArray(rawMembers)) return fail(res, 400, 'memberEmails must be an array');
    const memberEmails = [...new Set(rawMembers.map(normEmail).filter((e) => e && e !== me.email))];
    if (memberEmails.length + 1 > GROUP_MAX_MEMBERS) {
      return fail(res, 400, `Group too large (max ${GROUP_MAX_MEMBERS} members including you)`);
    }
    for (const email of memberEmails) {
      if (!findUser(email)) return fail(res, 404, `User not found: ${email}`);
    }
    // Blocked pairs cannot be put in a group together (checked pairwise).
    const all = [me.email, ...memberEmails];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        if (isBlocked(all[i], all[j])) {
          return fail(res, 403, 'A blocked user cannot be added to this group');
        }
      }
    }
    const group = {
      id: crypto.randomUUID(), name, adminEmail: me.email,
      members: all, createdAt: Date.now(),
    };
    store.data.groups.push(group);
    await store.save();
    pushToMany(group.members, { type: 'group-updated', group: publicGroup(group) }, me.email);
    return sendJson(res, 201, { group: publicGroup(group) });
  }

  if (route === 'GET /api/groups') {
    const groups = store.data.groups
      .filter((g) => g.members.includes(me.email))
      .sort((a, b) => a.createdAt - b.createdAt)
      .map(publicGroup);
    return sendJson(res, 200, { groups });
  }

  const groupMembersMatch = /^\/api\/groups\/([^/]+)\/members$/.exec(url.pathname);
  if (req.method === 'POST' && groupMembersMatch) {
    const group = findGroup(decodeURIComponent(groupMembersMatch[1]));
    if (!group) return fail(res, 404, 'Group not found');
    if (group.adminEmail !== me.email) return fail(res, 403, 'Only the group admin can add members');
    const body = await readBody(req);
    const email = normEmail(body.email);
    if (!email) return fail(res, 400, 'email is required');
    if (!findUser(email)) return fail(res, 404, 'User not found');
    if (group.members.includes(email)) {
      return sendJson(res, 200, { group: publicGroup(group) }); // idempotent
    }
    if (group.members.length + 1 > GROUP_MAX_MEMBERS) {
      return fail(res, 400, `Group is full (max ${GROUP_MAX_MEMBERS} members)`);
    }
    if (group.members.some((m) => isBlocked(m, email))) {
      return fail(res, 403, 'A blocked user cannot be added to this group');
    }
    group.members.push(email);
    await store.save();
    pushToMany(group.members, { type: 'group-updated', group: publicGroup(group) }, me.email);
    return sendJson(res, 200, { group: publicGroup(group) });
  }

  const groupLeaveMatch = /^\/api\/groups\/([^/]+)\/leave$/.exec(url.pathname);
  if (req.method === 'POST' && groupLeaveMatch) {
    const group = findGroup(decodeURIComponent(groupLeaveMatch[1]));
    if (!group) return fail(res, 404, 'Group not found');
    if (!group.members.includes(me.email)) return fail(res, 403, 'You are not a member of this group');
    group.members = group.members.filter((e) => e !== me.email);
    let remaining = null;
    if (group.members.length === 0) {
      store.data.groups = store.data.groups.filter((g) => g.id !== group.id);
    } else {
      if (group.adminEmail === me.email) group.adminEmail = group.members[0]; // hand over admin
      remaining = publicGroup(group);
    }
    await store.save();
    if (remaining) pushToMany(group.members, { type: 'group-updated', group: remaining });
    return sendJson(res, 200, { ok: true, group: remaining });
  }

  /* ----- messages ----- */

  if (route === 'POST /api/messages') {
    const body = await readBody(req);
    const toEmail = normEmail(body.toEmail);
    const groupId = cleanStr(body.groupId) || null;
    if (Boolean(toEmail) === Boolean(groupId)) {
      return fail(res, 400, 'Exactly one of toEmail or groupId is required');
    }
    const kind = body.kind === undefined ? 'text' : body.kind;
    if (!['text', 'image', 'voice'].includes(kind)) return fail(res, 400, 'kind must be text, image or voice');
    const text = typeof body.text === 'string' ? body.text : '';
    if (text.length > TEXT_LIMIT) return fail(res, 400, `Text too long (max ${TEXT_LIMIT} characters)`);
    if (kind === 'text' && !text.trim()) return fail(res, 400, 'text is required');

    let mediaBase64 = null;
    let mediaMime = null;
    let durationSec = null;
    if (kind === 'image' || kind === 'voice') {
      const media = parseMedia(kind, body);
      if (media.error) return fail(res, media.status, media.error);
      mediaBase64 = media.mediaBase64;
      mediaMime = media.mediaMime;
      if (kind === 'voice' && body.durationSec !== undefined && body.durationSec !== null) {
        const d = Number(body.durationSec);
        if (!Number.isFinite(d) || d < 0 || d > 3600) return fail(res, 400, 'Invalid durationSec');
        durationSec = d;
      }
    }

    let group = null;
    if (groupId) {
      group = findGroup(groupId);
      if (!group) return fail(res, 404, 'Group not found');
      if (!group.members.includes(me.email)) return fail(res, 403, 'You are not a member of this group');
      // Note: blocks do not hide group messages from existing members
      // (blocking stops DMs/signaling/search/group-adds). See README.
    } else {
      if (!findUser(toEmail)) return fail(res, 404, 'User not found');
      if (isBlocked(me.email, toEmail)) return fail(res, 403, 'Messaging is blocked between these users');
    }

    const message = {
      id: crypto.randomUUID(),
      fromEmail: me.email,
      toEmail: group ? null : toEmail,
      groupId: group ? group.id : null,
      kind,
      text,
      mediaBase64,
      mediaMime,
      durationSec,
      ts: Date.now(),
      readBy: [me.email],
      deleted: false,
    };
    store.data.messages.push(message);
    await store.save();
    if (group) pushToMany(group.members, { type: 'message', message }, me.email);
    else pushTo(toEmail, { type: 'message', message });
    return sendJson(res, 201, { message });
  }

  if (route === 'GET /api/messages') {
    const withEmail = normEmail(url.searchParams.get('with') || '');
    const groupId = cleanStr(url.searchParams.get('group') || '') || null;
    if (Boolean(withEmail) === Boolean(groupId)) {
      return fail(res, 400, 'Exactly one of with or group query parameter is required');
    }
    let messages;
    if (groupId) {
      const group = findGroup(groupId);
      if (!group) return fail(res, 404, 'Group not found');
      if (!group.members.includes(me.email)) return fail(res, 403, 'You are not a member of this group');
      messages = store.data.messages.filter((m) => m.groupId === groupId);
    } else {
      messages = store.data.messages.filter(
        (m) =>
          (m.fromEmail === me.email && m.toEmail === withEmail) ||
          (m.fromEmail === withEmail && m.toEmail === me.email)
      );
    }
    messages = messages.sort((a, b) => a.ts - b.ts).slice(-MESSAGES_MAX);
    return sendJson(res, 200, { messages });
  }

  if (route === 'POST /api/messages/read') {
    const body = await readBody(req);
    const withEmail = normEmail(body.withEmail || body.with);
    const groupId = cleanStr(body.groupId) || null;
    if (Boolean(withEmail) === Boolean(groupId)) {
      return fail(res, 400, 'Exactly one of withEmail or groupId is required');
    }
    let group = null;
    if (groupId) {
      group = findGroup(groupId);
      if (!group) return fail(res, 404, 'Group not found');
      if (!group.members.includes(me.email)) return fail(res, 403, 'You are not a member of this group');
    }
    let updated = 0;
    for (const m of store.data.messages) {
      const inScope = group
        ? m.groupId === group.id
        : m.fromEmail === withEmail && m.toEmail === me.email;
      if (inScope && m.fromEmail !== me.email && !m.readBy.includes(me.email)) {
        m.readBy.push(me.email);
        updated++;
      }
    }
    if (updated > 0) await store.save();
    const receipt = {
      type: 'read',
      byEmail: me.email,
      withEmail: group ? null : withEmail,
      groupId: group ? group.id : null,
    };
    if (group) pushToMany(group.members, receipt, me.email);
    else pushTo(withEmail, receipt);
    return sendJson(res, 200, { ok: true, updated });
  }

  const deleteMessageMatch = /^\/api\/messages\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'DELETE' && deleteMessageMatch) {
    const message = store.data.messages.find((m) => m.id === decodeURIComponent(deleteMessageMatch[1]));
    if (!message) return fail(res, 404, 'Message not found');
    if (message.fromEmail !== me.email) return fail(res, 403, 'Only the sender can delete this message');
    if (!message.deleted) {
      message.deleted = true;
      message.text = '';
      message.mediaBase64 = null;
      message.mediaMime = null;
      message.durationSec = null;
      await store.save();
      const event = {
        type: 'message-deleted',
        id: message.id,
        fromEmail: message.fromEmail,
        toEmail: message.toEmail,
        groupId: message.groupId,
        message,
      };
      if (message.groupId) {
        const group = findGroup(message.groupId);
        if (group) pushToMany(group.members, event, me.email);
      } else if (message.toEmail) {
        pushTo(message.toEmail, event);
      }
    }
    return sendJson(res, 200, { ok: true, message });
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
    const myEmail = me.email;
    const affectedGroups = [];
    // Group memberships: leave every group, hand over admin, drop empty groups.
    for (const group of store.data.groups) {
      if (!group.members.includes(myEmail)) continue;
      group.members = group.members.filter((e) => e !== myEmail);
      if (group.members.length > 0 && group.adminEmail === myEmail) {
        group.adminEmail = group.members[0];
      }
      affectedGroups.push(group);
    }
    store.data.groups = store.data.groups.filter((g) => g.members.length > 0);
    // Messages: DMs involving me are removed entirely (previous behaviour);
    // my group messages become tombstones so group history stays consistent;
    // my email is scrubbed from other messages' readBy.
    store.data.messages = store.data.messages.filter((m) => {
      if (m.groupId) {
        if (m.fromEmail === myEmail) {
          m.deleted = true;
          m.text = '';
          m.mediaBase64 = null;
          m.mediaMime = null;
          m.durationSec = null;
        }
        m.readBy = m.readBy.filter((e) => e !== myEmail);
        return true;
      }
      return m.fromEmail !== myEmail && m.toEmail !== myEmail;
    });
    store.data.users = store.data.users.filter((u) => u.id !== me.id);
    store.data.blocks = store.data.blocks.filter(
      (b) => b.blockerEmail !== myEmail && b.blockedEmail !== myEmail
    );
    store.data.sessions = store.data.sessions.filter((s) => s.userId !== me.id);
    await store.save();
    for (const group of affectedGroups) {
      if (group.members.length > 0) {
        pushToMany(group.members, { type: 'group-updated', group: publicGroup(group) });
      }
    }
    const set = socketsByEmail.get(myEmail);
    if (set) for (const conn of [...set]) conn.close(1000);
    broadcast({ type: 'presence', email: myEmail, online: false, lastSeen: Date.now() });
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
  storeReady.then(() => {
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
    const wasOnline = socketsByEmail.has(user.email) && socketsByEmail.get(user.email).size > 0;
    if (!socketsByEmail.has(user.email)) socketsByEmail.set(user.email, new Set());
    socketsByEmail.get(user.email).add(conn);
    user.online = true;
    user.lastSeen = Date.now();
    schedulePersist();
    if (!wasOnline) broadcastPresence(user); // to all, incl. the new socket
    // Snapshot: tell the new socket who else is currently online.
    for (const email of socketsByEmail.keys()) {
      if (email === user.email) continue;
      const other = findUser(email);
      if (other) {
        conn.send({
          type: 'presence', email: other.email, online: true,
          lastSeen: typeof other.lastSeen === 'number' ? other.lastSeen : null,
        });
      }
    }

    conn.onClose = () => {
      const set = socketsByEmail.get(user.email);
      if (set) { set.delete(conn); if (set.size === 0) socketsByEmail.delete(user.email); }
      if (!socketsByEmail.has(user.email)) {
        const fresh = findUser(user.email); // may be gone (account deleted)
        if (fresh) {
          fresh.online = false;
          fresh.lastSeen = Date.now();
          schedulePersist();
          broadcastPresence(fresh);
        }
      }
    };
    conn.onMessage = (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return conn.send({ type: 'error', error: 'Invalid JSON' }); }
      if (!msg || typeof msg.type !== 'string') return conn.send({ type: 'error', error: 'Invalid message' });
      touchLastSeen(user);
      if (msg.type === 'ping') return conn.send({ type: 'pong' });
      if (msg.type === 'typing') {
        const toEmail = normEmail(msg.toEmail);
        const groupId = cleanStr(msg.groupId) || null;
        if (Boolean(toEmail) === Boolean(groupId)) {
          return conn.send({ type: 'error', error: 'Exactly one of toEmail or groupId is required' });
        }
        const event = { type: 'typing', fromEmail: user.email, toEmail: groupId ? null : toEmail, groupId };
        if (groupId) {
          const group = findGroup(groupId);
          if (!group) return conn.send({ type: 'error', error: 'Group not found' });
          if (!group.members.includes(user.email)) return conn.send({ type: 'error', error: 'Not a group member' });
          pushToMany(group.members, event, user.email);
        } else {
          if (!findUser(toEmail)) return conn.send({ type: 'error', error: 'User not found' });
          if (isBlocked(user.email, toEmail)) return conn.send({ type: 'error', error: 'Blocked' });
          pushTo(toEmail, event); // ephemeral: offline recipient = silently dropped
        }
        return;
      }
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
  }).catch((err) => {
    console.error('[server] ws upgrade before store ready', err);
    socket.destroy();
  });
});

// Keep idle sockets alive through free-host proxies; reap dead ones.
const heartbeat = setInterval(() => {
  for (const set of socketsByEmail.values()) for (const conn of set) conn.ping();
}, 30000);
heartbeat.unref();

/* ---------------- boot + graceful shutdown ---------------- */

if (require.main === module) {
  storeReady
    .then((mode) => {
      server.listen(PORT, HOST, () => {
        console.log(
          `S messenger server listening on http://${HOST}:${PORT} ` +
          `(data: ${DATA_FILE}, persistence: ${mode})`
        );
      });
    })
    .catch((err) => {
      // Remote persistence configured but unreachable: fail closed rather
      // than serve (and later overwrite) an empty local DB.
      console.error('[server] store init failed, exiting:', err);
      process.exit(1);
    });
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down…`);
    clearInterval(heartbeat);
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    for (const set of socketsByEmail.values()) for (const conn of set) conn.close(1001);
    server.close(async () => {
      // Flush presence/lastSeen too — but never snapshot-save before the
      // initial load finished, or an empty DB could overwrite remote data.
      if (storeLoaded) await store.save().catch(() => {});
      await store.flush().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { server, store };
