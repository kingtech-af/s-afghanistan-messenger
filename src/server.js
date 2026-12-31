'use strict';
/**
 * S+ — backend server.
 * Zero npm dependencies: node:http + node:crypto (scrypt) + hand-rolled
 * WebSocket (src/ws.js) + JSON store with atomic writes (src/store.js),
 * optionally mirrored to Upstash Redis REST for ephemeral-disk hosts.
 *
 * Config (env): PORT (default 3000), DATA_FILE (default ./data/db.json),
 * TOKEN_TTL_DAYS (default 30). Optional: HOST, AUTH_RATE_LIMIT (per 15 min/IP),
 * UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (+ UPSTASH_REDIS_KEY),
 * TURN_URL / TURN_USERNAME / TURN_CREDENTIAL (served by GET /api/ice),
 * email verification: EMAIL_WEBHOOK_URL + EMAIL_WEBHOOK_SECRET (POSTs
 * JSON {to,subject,text,secret}; first priority), or BREVO_API_KEY +
 * EMAIL_FROM (HTTPS API; Render free tier blocks outbound SMTP), or
 * RESEND_API_KEY + EMAIL_FROM, or SMTP_HOST/PORT/USER/PASS + EMAIL_FROM
 * as fallback (see src/email.js;
 * without a provider, verification is disabled and signup works as before).
 * Phone signup (v2.15): SMS code via Twilio/Vonage/webhook env (src/sms.js);
 * without an SMS provider, phone signup returns 503 SMS_NOT_CONFIGURED.
 * Arabzada AI: AI_API_KEY (+ AI_BASE_URL OpenAI-compatible, AI_MODEL) for a
 * free-tier key (e.g. Groq); without a key, src/ai.js tries several free
 * keyless providers (Kilo/OVH/LLM7/Pollinations) with fallbacks.
 */
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const { Store } = require('./store');
const { handleUpgrade } = require('./ws');
const { emailConfig, sendVerificationEmail } = require('./email');
const { smsConfig, sendVerificationSms } = require('./sms');
const { askAi } = require('./ai');
const { sendPrivacy } = require('./privacy');
const oauth = require('./oauth'); // v2.23 Google/Facebook login (free)

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'db.json');
const TOKEN_TTL_MS = (parseFloat(process.env.TOKEN_TTL_DAYS || '30') || 30) * 24 * 60 * 60 * 1000;
const AUTH_RATE_LIMIT = parseInt(process.env.AUTH_RATE_LIMIT || '60', 10); // per IP per 15 min
const BODY_LIMIT = 600 * 1024; // fits 300KB media as base64 (~400KB) + JSON overhead
const MESSAGE_BODY_LIMIT = 7.5 * 1024 * 1024; // v2.22: 5MB video as base64 (~6.7MB) + JSON
const TEXT_LIMIT = 4000;
const IMAGE_LIMIT = 300 * 1024; // decoded bytes
const AVATAR_LIMIT = 60 * 1024; // decoded bytes (app sends ~256px JPEG)
const VOICE_LIMIT = 200 * 1024; // decoded bytes
const VIDEO_LIMIT = 5 * 1024 * 1024; // decoded bytes; free-tier friendly cap
const GROUP_MAX_MEMBERS = 100; // including the creator/admin
const SEARCH_MAX = 20;
const MESSAGES_MAX = 200; // last N per conversation/group
/* v2.27 (King's decision 2026-12-23): every message (text, photo, voice,
 * video and call-end card, 1:1 and group) is hard-deleted from the server
 * 48 hours after it was sent. This keeps the free database small and
 * limits how long chat history exists. MESSAGE_TTL_HOURS may override
 * (tests); the shipped default is exactly 48. */
const MESSAGE_TTL_HOURS = (() => {
  const v = parseFloat(process.env.MESSAGE_TTL_HOURS || '48');
  return Number.isFinite(v) && v > 0 ? v : 48;
})();
const MESSAGE_TTL_MS = MESSAGE_TTL_HOURS * 60 * 60 * 1000;
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const VOICE_MIMES = new Set(['audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/aac']);
const VIDEO_MIMES = new Set(['video/mp4', 'video/3gpp', 'video/webm', 'video/quicktime']);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/* Email verification at signup (active only when an email provider is
 * configured — see src/email.js). Codes: 6 digits, hashed at rest,
 * 10-minute expiry, max 5 attempts, 60-second resend cooldown. */
const EMAIL_CFG = emailConfig();
const EMAIL_CODE_TTL_MS = Math.max(0.001, parseFloat(process.env.EMAIL_CODE_TTL_MIN || '10') || 10) * 60 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const EMAIL_RESEND_COOLDOWN_MS =
  Math.max(0, parseFloat(process.env.EMAIL_RESEND_COOLDOWN_SEC || '60') || 0) * 1000;
/* v2.18: never let a slow/blocked mail provider (SMTP timeout on Render
 * free tier) hold register/resend/login responses hostage — the app showed
 * "connection to server failed" while the account/code were already saved.
 * Sending continues in the background; the response reports true/false if
 * the provider answered within this grace window, else 'pending'. */
const CODE_SEND_GRACE_MS =
  Math.max(0, parseInt(process.env.CODE_SEND_GRACE_MS || '2500', 10) || 0);
if (EMAIL_CFG.enabled) {
  console.log(`[email] verification enabled via ${EMAIL_CFG.provider}`);
} else if (EMAIL_CFG.provider) {
  console.log('[email] verification force-disabled (EMAIL_VERIFICATION=off)');
}
/* Phone signup (v2.15): same 6-digit code rules as email, delivered by SMS.
 * Active only when an SMS provider is configured (src/sms.js). */
const SMS_CFG = smsConfig();
if (SMS_CFG.enabled) console.log(`[sms] phone verification enabled via ${SMS_CFG.provider}`);
else console.log('[sms] no SMS provider configured; phone signup disabled');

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
    splusId: u.splusId || null,
    email: u.email,
    province: u.province,
    displayName: u.displayName || emailPrefix(u.email),
    // v2.11 profile photo (small square JPEG/PNG/WebP, base64) or null;
    // clients fall back to the initial-letter avatar when null.
    avatarBase64: u.avatarBase64 || null,
    avatarMime: u.avatarBase64 ? (u.avatarMime || 'image/jpeg') : null,
    avatarUpdatedAt: u.avatarBase64 ? (u.avatarUpdatedAt || null) : null,
    emailVerified: u.emailVerified !== false,
    // v2.15 phone accounts: phone is the public identifier; email holds an
    // internal key (digits@phone.splus) so chats/groups keep working.
    phone: u.phone || null,
    phoneVerified: u.phone ? u.phoneVerified !== false : false,
    accountType: u.phone && String(u.email).endsWith('@phone.splus')
      ? 'phone' : 'email',
    // v2.23 social login providers linked to this account.
    authProviders: [
      ...(u.googleId ? ['google'] : []),
      ...(u.facebookId ? ['facebook'] : []),
    ],
    online: Boolean(u.online),
    lastSeen: typeof u.lastSeen === 'number' ? u.lastSeen : null,
  };
}
const findUser = (email) => store.data.users.find((u) => u.email === email);
/* v2.15 phone identifiers: stored E.164 (+<dial><number>, 7-15 digits). */
const PHONE_RE = /^\+[1-9][0-9]{6,14}$/;
const normPhone = (v) => {
  if (typeof v !== 'string') return '';
  let t = v.replace(/[\s\-().]/g, '');
  if (t.startsWith('00')) t = '+' + t.slice(2);
  return PHONE_RE.test(t) ? t : '';
};
const findUserByPhone = (phone) =>
  phone ? store.data.users.find((u) => u.phone === phone) : undefined;
const phoneInternalEmail = (phone) => `${phone.slice(1)}@phone.splus`;
/* Login/verify identifier: an email, or a phone number. */
function findByIdentifier(raw) {
  const t = typeof raw === 'string' ? raw.trim() : '';
  if (t.includes('@')) return findUser(normEmail(t));
  const phone = normPhone(t);
  return phone ? findUserByPhone(phone) : undefined;
}
const findGroup = (id) => store.data.groups.find((g) => g.id === id);
/* v2.8: every account gets a unique 8-digit numeric S+ ID (username).
 * Existing accounts are assigned one on first request after deploy. */
const SPLUS_ID_RE = /^[1-9][0-9]{7}$/;
function newSplusId() {
  const taken = new Set(store.data.users.map((u) => u.splusId).filter(Boolean));
  for (let i = 0; i < 1000; i++) {
    const id = String(crypto.randomInt(10000000, 100000000));
    if (!taken.has(id)) return id;
  }
  throw new Error('could not allocate S+ ID');
}
let splusIdsReady = false;
async function ensureSplusIds() {
  if (splusIdsReady) return;
  splusIdsReady = true;
  let changed = false;
  const seen = new Set();
  for (const u of store.data.users) {
    if (!SPLUS_ID_RE.test(u.splusId || '') || seen.has(u.splusId)) {
      u.splusId = newSplusId(); changed = true;
    }
    seen.add(u.splusId);
  }
  if (changed) await store.save();
}
const findUserBySplusId = (id) =>
  store.data.users.find((u) => u.splusId === id);
/* QR payloads: "SPLUS:12345678", "splus://add/12345678", a bare ID, or any
 * text/URL containing the SPLUS marker. Returns the 8-digit ID or null. */
function parseSplusQr(raw) {
  const t = String(raw || '').trim();
  if (SPLUS_ID_RE.test(t)) return t;
  const m = /SPLUS\D{0,12}([1-9][0-9]{7})/i.exec(t);
  return m ? m[1] : null;
}
const safeDecode = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
const tokenHash = (t) => crypto.createHash('sha256').update(t).digest('hex');

/* ---- email verification helpers ---- */
const codeHash = (user, code) =>
  crypto.createHash('sha256').update(`${user.id}:${code}`).digest('hex');
function newVerificationCode(user, channel) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  user.verification = {
    channel: channel || 'email',
    codeHash: codeHash(user, code),
    expiresAt: Date.now() + EMAIL_CODE_TTL_MS,
    attempts: 0,
    lastSentAt: Date.now(),
  };
  return code;
}
async function sendCode(user, code) {
  const channel = (user.verification && user.verification.channel) || 'email';
  try {
    if (channel === 'phone') {
      await sendVerificationSms(user.phone, code,
        Math.round(EMAIL_CODE_TTL_MS / 60000), { config: SMS_CFG });
    } else {
      await sendVerificationEmail(user.email, code, Math.round(EMAIL_CODE_TTL_MS / 60000), { config: EMAIL_CFG });
    }
    return true;
  } catch (err) {
    console.error(`[${channel}] verification send failed via ${channel === 'email' ? EMAIL_CFG.provider : channel}: ${err.message}`);
    return false;
  }
}
/* Start sending now, but only wait CODE_SEND_GRACE_MS for the result.
 * Returns true (sent), false (provider failed fast), or 'pending'
 * (still sending in the background — honest, not a false "sent"). */
async function queueCodeSend(user, code) {
  const sending = sendCode(user, code);
  sending.catch(() => {}); // sendCode already logs; never unhandled
  if (CODE_SEND_GRACE_MS <= 0) return 'pending';
  let timer;
  const grace = new Promise((r) => { timer = setTimeout(() => r('pending'), CODE_SEND_GRACE_MS); });
  try { return await Promise.race([sending, grace]); }
  finally { clearTimeout(timer); }
}
/* An account is usable when its signup channel is verified. Legacy/email
 * accounts keep the old rule; phone accounts need phoneVerified. */
const isVerified = (u) => {
  if (u.phone && String(u.email).endsWith('@phone.splus')) {
    return u.phoneVerified !== false;
  }
  return !EMAIL_CFG.enabled || u.emailVerified !== false;
};
const needsCode = (u) => !isVerified(u);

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

const MAX_SESSIONS_PER_USER = 5;
async function issueToken(user) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  // Prune expired sessions and cap concurrent sessions per user, so a
  // leaked/old token cannot live forever alongside unlimited new ones.
  store.data.sessions = store.data.sessions.filter((x) => x.expiresAt > now);
  const mine = store.data.sessions.filter((x) => x.userId === user.id);
  if (mine.length >= MAX_SESSIONS_PER_USER) {
    const drop = new Set(mine.slice(0, mine.length - MAX_SESSIONS_PER_USER + 1));
    store.data.sessions = store.data.sessions.filter((x) => !drop.has(x));
  }
  store.data.sessions.push({ tokenHash: tokenHash(token), userId: user.id, expiresAt: now + TOKEN_TTL_MS });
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

/* ---- v2.23 social login (Google/Facebook) ----
 * Find by provider id, else link to the existing account with the same
 * verified email (so King's email account and Google account become one),
 * else create a fresh account. Social accounts get an unusable random
 * password hash; email+password login keeps working for linked accounts. */
async function upsertSocialUser(provider, profile) {
  const idField = provider === 'google' ? 'googleId' : 'facebookId';
  let user = store.data.users.find((u) => u[idField] === profile.providerId);
  if (!user && profile.email && profile.emailVerified) {
    user = findUser(profile.email);
  }
  if (user) {
    let changed = false;
    if (user[idField] !== profile.providerId) {
      user[idField] = profile.providerId; changed = true;
    }
    if (profile.emailVerified && user.emailVerified === false) {
      user.emailVerified = true; user.verification = null; changed = true;
    }
    if (changed) await store.save();
    return user;
  }
  const email = profile.email ||
    `${provider}${profile.providerId}@${provider}.splus`;
  user = {
    id: crypto.randomUUID(), splusId: newSplusId(),
    email, phone: null, phoneVerified: false,
    province: '', displayName: profile.displayName || emailPrefix(email),
    online: false, lastSeen: Date.now(),
    passwordHash: await hashPassword(crypto.randomBytes(32).toString('hex')),
    createdAt: Date.now(),
    avatarBase64: null, avatarMime: null, avatarUpdatedAt: null,
    emailVerified: true, verification: null,
    googleId: provider === 'google' ? profile.providerId : null,
    facebookId: provider === 'facebook' ? profile.providerId : null,
  };
  store.data.users.push(user);
  await store.save();
  return user;
}
/* One-time codes handed to the app via splus://auth?code=... and exchanged
 * once (5 min) for a session token, so the token itself never travels in
 * a deep link. Hashed at rest in memory; a server restart just means the
 * user taps the login button again. */
const socialCodes = new Map(); // codeHash -> { userId, expiresAt }
function newSocialCode(user) {
  const code = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  for (const [k, v] of socialCodes) if (v.expiresAt < now) socialCodes.delete(k);
  socialCodes.set(tokenHash(code), { userId: user.id, expiresAt: now + 5 * 60 * 1000 });
  return code;
}

const isBlocked = (a, b) =>
  store.data.blocks.some(
    (x) => (x.blockerEmail === a && x.blockedEmail === b) || (x.blockerEmail === b && x.blockedEmail === a)
  );

/* Free-tier sustainability (2026-12-24): every remote save re-uploads the
 * WHOLE gzipped DB snapshot to Upstash, so save frequency is the main
 * bandwidth cost. Presence/lastSeen is volatile: keep it in memory only
 * (it is written opportunistically by the next real save, and online is
 * reset at boot anyway) — it must never trigger a snapshot upload. The
 * old 15s presence save could upload the full DB ~5,760x/day while any
 * phone stayed connected, which is how the 10 GB/month free bandwidth
 * was exhausted. Non-critical mutations (read receipts, Arabzada
 * history) coalesce into one delayed save; messages, deletions,
 * accounts and groups still save immediately. */
let persistTimer = null;
function schedulePersist(delayMs = 30000) {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    store.save().catch((err) => console.error('[store] throttled save failed', err));
  }, delayMs);
  if (persistTimer.unref) persistTimer.unref();
}
function touchLastSeen(user) {
  const now = Date.now();
  // In-memory only, updated at most once a minute per user.
  if (!user.lastSeen || now - user.lastSeen >= 60000) user.lastSeen = now;
}

/* v2.27: 48-hour auto-delete. Expired messages are removed from memory
 * first (so they are never served again), then persisted. A save only
 * happens when something was actually pruned, so the sweep itself does
 * not burn free-tier database bandwidth. Affected online users get a
 * 'messages-expired' push so an open chat refreshes at once. */
let lastPruneAt = 0;
function pruneExpiredMessages(now = Date.now()) {
  lastPruneAt = now;
  if (!storeLoaded || !Array.isArray(store.data.messages)) return 0;
  const cutoff = now - MESSAGE_TTL_MS;
  const expired = [];
  const kept = [];
  for (const m of store.data.messages) {
    if (typeof m.ts === 'number' && m.ts > cutoff) kept.push(m);
    else expired.push(m);
  }
  // Same sweep also drops expired sessions so the snapshot cannot grow
  // forever with dead tokens; one save covers both prunes.
  const sessionsBefore = store.data.sessions.length;
  store.data.sessions = store.data.sessions.filter((x) => x.expiresAt > now);
  const sessionsPruned = sessionsBefore - store.data.sessions.length;
  if (!expired.length && !sessionsPruned) return 0;
  store.data.messages = kept;
  store.save().catch((err) =>
    console.error('[ttl] save after pruning failed', err));
  if (!expired.length) return 0;
  const ids = expired.map((m) => m.id).filter(Boolean);
  const recipients = new Set();
  for (const m of expired) {
    if (m.fromEmail) recipients.add(m.fromEmail);
    if (m.toEmail) recipients.add(m.toEmail);
    if (m.groupId) {
      const g = store.data.groups.find((x) => x.id === m.groupId);
      if (g) for (const e of g.members) recipients.add(e);
    }
  }
  for (const email of recipients) {
    pushTo(email, { type: 'messages-expired', ids, messageTtlHours: MESSAGE_TTL_HOURS });
  }
  console.log(`[ttl] auto-deleted ${expired.length} message(s) older than ${MESSAGE_TTL_HOURS}h`);
  return expired.length;
}
/* Lazy sweep on traffic, at most once a minute (plus boot + interval). */
function maybePruneExpiredMessages() {
  if (Date.now() - lastPruneAt >= 60 * 1000) pruneExpiredMessages();
}

/* ---------------- rate limiting ---------------- */
const rateHits = new Map(); // key -> [timestamps]
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const hits = (rateHits.get(key) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  rateHits.set(key, hits);
  if (rateHits.size > 10000) rateHits.clear(); // crude memory guard
  return hits.length > limit;
}
/* Behind Render's proxy every socket looks like the proxy; the real client
 * IP is the first X-Forwarded-For entry. Only trust it when it parses as an
 * IP; direct deployments without a proxy simply get the socket address. */
function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (/^[0-9a-fA-F.:]{3,45}$/.test(xff)) return xff;
  return req.socket.remoteAddress || 'unknown';
}
/* Failed-login lockout per account: 10 failures / 15 min -> 429, even from
 * rotating IPs. Successful login clears the counter. */
const loginFailures = new Map(); // email -> [timestamps]
function loginLocked(email) {
  const now = Date.now();
  const hits = (loginFailures.get(email) || []).filter((t) => now - t < 15 * 60 * 1000);
  loginFailures.set(email, hits);
  return hits.length >= 10;
}
function recordLoginFailure(email) {
  const hits = loginFailures.get(email) || [];
  hits.push(Date.now());
  loginFailures.set(email, hits);
  if (loginFailures.size > 10000) loginFailures.clear();
}

/* ---------------- WebSocket registry + presence ---------------- */
const socketsByEmail = new Map(); // email -> Set<WSConnection>
/* Call signalling queued briefly for a callee whose socket is reconnecting
 * (app just opened, network blip). Without this the offer was dropped and
 * the call never rang. Entries expire after SIGNAL_QUEUE_TTL_MS. */
const SIGNAL_QUEUE_TTL_MS = 60 * 1000;
const SIGNAL_QUEUE_MAX = 100;
const pendingSignals = new Map(); // email -> [{id, event, ts, deliveredAt}]
/* v2.6 store-and-forward: a signal is queued even when pushTo() reports
 * success, because a half-dead recipient socket accepts writes into the
 * void (King's v2.5 report: answer acked only after 38s, ICE FAILED).
 * The entry is removed when the recipient acks receipt (WS
 * 'signal-received' or POST /api/signals/ack), when it expires, or when
 * the recipient polls it via GET /api/signals and acks. Clients dedupe
 * by signal id, so redelivery is harmless. */
const seenSignalIds = new Map(); // `${fromEmail}|${id}` -> ts (sender dedupe)
function signalIdOf(data) {
  return data && typeof data === 'object' && typeof data.id === 'string'
    ? data.id.slice(0, 80) : '';
}
function pruneSignals(email) {
  const now = Date.now();
  const list = (pendingSignals.get(email) || [])
    .filter((e) => now - e.ts < SIGNAL_QUEUE_TTL_MS);
  if (list.length) pendingSignals.set(email, list);
  else pendingSignals.delete(email);
  return list;
}
function queueSignal(email, event, delivered) {
  const now = Date.now();
  const list = pruneSignals(email);
  const id = signalIdOf(event.data);
  const existing = id ? list.find((e) => e.id === id) : null;
  if (existing) {
    if (delivered && !existing.deliveredAt) existing.deliveredAt = now;
    return;
  }
  list.push({ id, event, ts: now, deliveredAt: delivered ? now : 0 });
  pendingSignals.set(email, list.slice(-SIGNAL_QUEUE_MAX));
}
function flushSignals(email, conn) {
  const list = pruneSignals(email);
  const now = Date.now();
  for (const e of list) {
    // Never-delivered entries go out immediately on (re)connect. Entries
    // already pushed but never receipt-acked are only re-sent after 45s,
    // so an old client that cannot ack/dedupe is not spammed with a
    // duplicate offer mid-call; v2.6 clients ack at once and also poll.
    if (!e.deliveredAt || now - e.deliveredAt > 45000) {
      if (conn.send(e.event)) e.deliveredAt = now;
    }
  }
}
function ackSignals(email, ids) {
  if (!Array.isArray(ids) || !ids.length) return 0;
  const drop = new Set(ids.map((x) => String(x).slice(0, 80)));
  const list = pruneSignals(email);
  const kept = list.filter((e) => !drop.has(e.id));
  if (kept.length) pendingSignals.set(email, kept);
  else pendingSignals.delete(email);
  return list.length - kept.length;
}
/* Deliver one call signal: dedupe resent copies (same id from the same
 * sender, e.g. WS + REST dual-send), push over WS if a socket exists,
 * and always queue for store-and-forward. Acks are the caller's job and
 * happen immediately on receipt, never after delivery. */
function deliverSignal(fromEmail, toEmail, data) {
  const id = signalIdOf(data);
  if (id) {
    const key = `${fromEmail}|${id}`;
    const now = Date.now();
    if (seenSignalIds.has(key) && now - seenSignalIds.get(key) < SIGNAL_QUEUE_TTL_MS) {
      return { delivered: false, queued: true, duplicate: true, id };
    }
    seenSignalIds.set(key, now);
    if (seenSignalIds.size > 5000) {
      for (const [k, ts] of seenSignalIds) {
        if (now - ts >= SIGNAL_QUEUE_TTL_MS) seenSignalIds.delete(k);
      }
    }
  }
  const event = { type: 'signal', fromEmail, data };
  const delivered = pushTo(toEmail, event);
  queueSignal(toEmail, event, delivered);
  return { delivered, queued: true, duplicate: false, id };
}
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
/* Presence goes only to people the user actually talks to: DM partners and
 * group co-members (never across a block). Strangers learn nothing. */
function relatedEmails(email) {
  const out = new Set();
  for (const m of store.data.messages) {
    if (m.groupId) continue;
    if (m.fromEmail === email && m.toEmail) out.add(m.toEmail);
    if (m.toEmail === email) out.add(m.fromEmail);
  }
  for (const g of store.data.groups) {
    if (g.members.includes(email)) for (const e of g.members) out.add(e);
  }
  out.delete(email);
  for (const e of [...out]) if (isBlocked(email, e)) out.delete(e);
  return out;
}
function broadcastPresence(user) {
  const event = {
    type: 'presence',
    email: user.email,
    online: Boolean(user.online),
    lastSeen: typeof user.lastSeen === 'number' ? user.lastSeen : null,
  };
  for (const email of relatedEmails(user.email)) pushTo(email, event);
  pushTo(user.email, event); // own other devices
}

/* Dynamic TURN credential providers (free tiers, configured by env only):
 * - Metered Open Relay: METERED_APP_NAME + METERED_API_KEY
 *   GET https://<app>.metered.live/api/v1/turn/credentials?apiKey=<key>
 * - Cloudflare Realtime TURN: CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN
 *   POST https://rtc.live.cloudflare.com/v1/turn/keys/<id>/credentials/generate-ice-servers
 * Results cached; failures degrade to STUN-only instead of breaking calls. */
let iceCache = { at: 0, servers: [] };
async function dynamicIceServers() {
  const metered = process.env.METERED_APP_NAME && process.env.METERED_API_KEY;
  const cloudflare = process.env.CLOUDFLARE_TURN_KEY_ID &&
    process.env.CLOUDFLARE_TURN_API_TOKEN;
  if (!metered && !cloudflare) return [];
  if (Date.now() - iceCache.at < 10 * 60 * 1000) return iceCache.servers;
  const out = [];
  try {
    if (metered) {
      const url = `https://${process.env.METERED_APP_NAME}.metered.live` +
        `/api/v1/turn/credentials?apiKey=${encodeURIComponent(process.env.METERED_API_KEY)}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (r.ok) {
        const arr = await r.json();
        if (Array.isArray(arr)) for (const e of arr) if (e && e.urls) out.push(e);
      }
    }
    if (cloudflare) {
      const url = 'https://rtc.live.cloudflare.com/v1/turn/keys/' +
        `${process.env.CLOUDFLARE_TURN_KEY_ID}/credentials/generate-ice-servers`;
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.CLOUDFLARE_TURN_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: 86400 }),
        signal: AbortSignal.timeout(8000),
      });
      if (r.ok) {
        const j = await r.json();
        const arr = Array.isArray(j.iceServers) ? j.iceServers : [j.iceServers];
        for (const e of arr) if (e && e.urls) out.push(e);
      }
    }
  } catch (err) {
    console.error('[ice] dynamic TURN fetch failed:', err.message);
  }
  if (out.length) iceCache = { at: Date.now(), servers: out };
  return out.length ? out : iceCache.servers;
}

/* ---------------- HTTP plumbing ---------------- */

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    // No CORS headers: the only client is the Android app (not a browser),
    // so web pages get no cross-origin read access to this API.
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'",
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
const fail = (res, status, error) => sendJson(res, status, { error });

function readBody(req) {
  // Only message sending may carry a (capped) video; every other route
  // keeps the small body limit.
  const limit = req.method === 'POST' && String(req.url || '').startsWith('/api/messages')
    ? MESSAGE_BODY_LIMIT : BODY_LIMIT;
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('JSON body must be an object'), { status: 400 }));
        }
        resolve(parsed);
      }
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
function parseMedia(kind, body, limitOverride) {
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
  if (!mediaBase64) return { error: 'mediaBase64 is required for image/voice/video messages', status: 400 };
  const allowed = kind === 'image' ? IMAGE_MIMES : kind === 'video' ? VIDEO_MIMES : VOICE_MIMES;
  if (!allowed.has(mediaMime)) {
    return { error: `Invalid mediaMime for ${kind} (allowed: ${[...allowed].join(', ')})`, status: 400 };
  }
  if (!BASE64_RE.test(mediaBase64) || mediaBase64.length % 4 === 1) {
    return { error: 'mediaBase64 is not valid base64', status: 400 };
  }
  const buf = Buffer.from(mediaBase64, 'base64');
  const decoded = buf.length;
  const limit = limitOverride || (kind === 'image' ? IMAGE_LIMIT : kind === 'video' ? VIDEO_LIMIT : VOICE_LIMIT);
  if (decoded > limit) {
    return { error: `${kind} too large (max ${Math.floor(limit / 1024)}KB decoded)`, status: 413 };
  }
  if (decoded === 0) return { error: 'mediaBase64 is empty', status: 400 };
  // Verify the actual file signature matches the declared mime, so a
  // renamed executable/script cannot ride in as an "image" or "voice".
  const sig = (bytes, offset = 0) => bytes.every((b, i) => buf[offset + i] === b);
  const magicOk =
    mediaMime === 'image/jpeg' ? sig([0xff, 0xd8, 0xff])
    : mediaMime === 'image/png' ? sig([0x89, 0x50, 0x4e, 0x47])
    : mediaMime === 'image/webp' ? sig([0x52, 0x49, 0x46, 0x46]) && sig([0x57, 0x45, 0x42, 0x50], 8)
    : mediaMime === 'audio/ogg' ? sig([0x4f, 0x67, 0x67, 0x53]) // OggS
    : mediaMime === 'audio/mpeg' ? sig([0x49, 0x44, 0x33]) || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)
    : mediaMime === 'audio/aac' ? buf[0] === 0xff && (buf[1] & 0xf6) === 0xf0
    : mediaMime === 'audio/mp4' ? sig([0x66, 0x74, 0x79, 0x70], 4) // ftyp
    : mediaMime === 'video/webm' ? sig([0x1a, 0x45, 0xdf, 0xa3]) // EBML
    : (mediaMime === 'video/mp4' || mediaMime === 'video/3gpp'
        || mediaMime === 'video/quicktime')
      ? sig([0x66, 0x74, 0x79, 0x70], 4) // ftyp box
    : false;
  if (!magicOk) return { error: 'Media content does not match mediaMime', status: 400 };
  return { mediaBase64, mediaMime };
}

/* ---------------- routes ---------------- */

async function handle(req, res) {
  await storeReady; // no-op after boot; remote failure = degraded mode, still serves
  maybePruneExpiredMessages(); // v2.27: never serve messages older than 48h
  await ensureSplusIds();
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;

  if (req.method === 'OPTIONS') return sendJson(res, 204, {});
  if (route === 'GET /health') return sendJson(res, 200, { ok: true, version: '2.28.1', messageTtlHours: MESSAGE_TTL_HOURS, counts: { users: store.data.users.length, messages: store.data.messages.length, groups: store.data.groups.length }, store: { remote: store.remoteEnabled, degraded: store.remoteDegraded, initError: store.initError, lastSaveOkAt: store.lastSaveOkAt, lastSaveError: store.lastSaveError, snapshotBytes: store.lastSnapshotBytes, remoteWrites: store.remoteWrites, skippedSaves: store.skippedSaves } });
  if (route === 'GET /') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html><head><meta charset="utf-8"><meta name="adoptmyapp" content="ama_2xhh9g"><title>S+</title></head><body><h1>S+</h1><p>Multilingual messaging app.</p></body></html>');
  }
  if (route === 'GET /privacy' || route === 'GET /privacy-policy') return sendPrivacy(res);

  // Transparent family control (King, 2026-12-27): visible parental
  // control for a child's phone. Pairing is explicit on the child phone,
  // child can stop/unpair, parent then sees sharing stopped. Latest
  // status only (no location history), small event list, in-memory only
  // (pairing resets on server redeploy/restart; S+ store untouched).
  // No messages, calls, searches, passwords or hidden mode.
  if (!globalThis.__family) globalThis.__family = new Map();
  if (url.pathname.startsWith('/api/family/')) {
    const famHash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
    const famToken = () => crypto.randomBytes(32).toString('hex');
    const famCode = () => {
      const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let c = '';
      const b = crypto.randomBytes(8);
      for (let i = 0; i < 8; i++) c += abc[b[i] % abc.length];
      return c.slice(0, 4) + '-' + c.slice(4);
    };
    const famClean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
    const famBearer = () => {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
      return m ? m[1].trim() : '';
    };
    const famByToken = (role) => {
      const h = famHash(famBearer());
      for (const f of globalThis.__family.values()) {
        if (role === 'parent' && f.parentHash === h) return f;
        if (role === 'child' && f.childHash && f.childHash === h) return f;
      }
      return null;
    };
    const famEvent = (f, type, text) => {
      f.events.unshift({ type, text: famClean(text, 160), time: Date.now() });
      f.events = f.events.slice(0, 30);
    };
    const famPublic = (f) => ({
      familyId: f.id,
      childName: f.childName || null,
      paired: !!f.childHash,
      sharing: !!f.sharing,
      stoppedAt: f.stoppedAt || null,
      lastSeen: f.status ? f.status.time : null,
      online: !!(f.sharing && f.status && Date.now() - f.status.time < 3 * 60 * 1000),
      status: f.status || null,
      rules: f.rules,
      events: f.events,
      pairingExpiresAt: f.pairingExpiresAt || null,
    });
    // Expire families idle > 30 days.
    for (const [id, f] of globalThis.__family) {
      if (Date.now() - f.updatedAt > 30 * 24 * 3600 * 1000) globalThis.__family.delete(id);
    }

    if (route === 'POST /api/family/create') {
      if (globalThis.__family.size > 5000) return fail(res, 429, 'busy');
      const parentToken = famToken();
      const code = famCode();
      const f = {
        id: crypto.randomBytes(8).toString('hex'),
        parentHash: famHash(parentToken), childHash: null,
        pairingHash: famHash(code.replace('-', '')),
        pairingExpiresAt: Date.now() + 30 * 60 * 1000,
        childName: null, sharing: false, stoppedAt: null, status: null,
        rules: { bedtimeStart: '21:30', bedtimeEnd: '07:00', dailyLimitMinutes: 0, blockedApps: [], message: '' },
        events: [], knownPackages: null, createdAt: Date.now(), updatedAt: Date.now(),
      };
      globalThis.__family.set(f.id, f);
      return sendJson(res, 201, { ok: true, familyId: f.id, parentToken, pairingCode: code, pairingExpiresAt: f.pairingExpiresAt });
    }
    if (route === 'POST /api/family/code') {
      const f = famByToken('parent');
      if (!f) return fail(res, 401, 'unauthorized');
      const code = famCode();
      f.pairingHash = famHash(code.replace('-', ''));
      f.pairingExpiresAt = Date.now() + 30 * 60 * 1000;
      f.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, pairingCode: code, pairingExpiresAt: f.pairingExpiresAt });
    }
    if (route === 'POST /api/family/pair') {
      const body = await readBody(req);
      const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const childName = famClean(body.childName, 60);
      if (code.length !== 8 || !childName) return fail(res, 400, 'code-or-name');
      const h = famHash(code);
      let found = null;
      for (const f of globalThis.__family.values()) {
        if (f.pairingHash === h && f.pairingExpiresAt > Date.now()) { found = f; break; }
      }
      if (!found) return fail(res, 401, 'bad-or-expired-code');
      const childToken = famToken();
      found.childHash = famHash(childToken);
      found.childName = childName;
      found.sharing = true;
      found.stoppedAt = null;
      found.pairingHash = null; // single use
      found.pairingExpiresAt = null;
      found.knownPackages = null;
      found.updatedAt = Date.now();
      famEvent(found, 'paired', 'تلفن پسر وصل شد');
      return sendJson(res, 200, { ok: true, familyId: found.id, childToken, rules: found.rules });
    }
    if (route === 'POST /api/family/status') {
      const f = famByToken('child');
      if (!f) return fail(res, 401, 'unauthorized');
      const body = await readBody(req);
      const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
      const usage = (Array.isArray(body.usage) ? body.usage : []).slice(0, 15).map((u) => ({
        label: famClean(u && u.label, 60), pkg: famClean(u && u.pkg, 120),
        minutes: Math.max(0, Math.min(1440, Math.round(Number(u && u.minutes) || 0))),
      })).filter((u) => u.pkg);
      const apps = (Array.isArray(body.apps) ? body.apps : []).slice(0, 120).map((a) => ({
        label: famClean(a && a.label, 60), pkg: famClean(a && a.pkg, 120),
      })).filter((a) => a.pkg);
      if (f.knownPackages && apps.length) {
        for (const a of apps) {
          if (!f.knownPackages.has(a.pkg)) famEvent(f, 'new-app', 'اپ تازه نصب شد: ' + (a.label || a.pkg));
        }
      }
      if (apps.length) f.knownPackages = new Set(apps.map((a) => a.pkg));
      f.status = {
        time: Date.now(),
        battery: num(body.battery, 0, 100),
        charging: body.charging === true,
        model: famClean(body.model, 60),
        lat: num(body.lat, -90, 90), lon: num(body.lon, -180, 180),
        acc: num(body.acc, 0, 100000), locTime: num(body.locTime, 0, Date.now() + 60000),
        usage, apps,
        usageGranted: body.usageGranted === true,
        totalMinutesToday: Math.max(0, Math.min(1440, Math.round(Number(body.totalMinutesToday) || 0))),
      };
      f.sharing = true;
      f.updatedAt = Date.now();
      return sendJson(res, 200, { ok: true, rules: f.rules });
    }
    if (route === 'GET /api/family/parent') {
      const f = famByToken('parent');
      if (!f) return fail(res, 401, 'unauthorized');
      return sendJson(res, 200, { ok: true, family: famPublic(f) });
    }
    if (route === 'POST /api/family/rules') {
      const f = famByToken('parent');
      if (!f) return fail(res, 401, 'unauthorized');
      const body = await readBody(req);
      const time = (v, dflt) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v || '')) ? String(v) : dflt;
      f.rules = {
        bedtimeStart: time(body.bedtimeStart, f.rules.bedtimeStart),
        bedtimeEnd: time(body.bedtimeEnd, f.rules.bedtimeEnd),
        dailyLimitMinutes: Math.max(0, Math.min(1440, Math.round(Number(body.dailyLimitMinutes) || 0))),
        blockedApps: (Array.isArray(body.blockedApps) ? body.blockedApps : [])
          .map((p) => famClean(p, 120)).filter((p) => /^[A-Za-z0-9_.]+$/.test(p)).slice(0, 60),
        message: famClean(body.message, 200),
      };
      f.updatedAt = Date.now();
      famEvent(f, 'rules', 'قانون‌های پدر به‌روز شد');
      return sendJson(res, 200, { ok: true, rules: f.rules });
    }
    if (route === 'GET /api/family/rules') {
      const f = famByToken('child');
      if (!f) return fail(res, 401, 'unauthorized');
      return sendJson(res, 200, { ok: true, rules: f.rules, sharing: f.sharing });
    }
    if (route === 'POST /api/family/stop') {
      const f = famByToken('child');
      if (!f) return fail(res, 401, 'unauthorized');
      f.sharing = false;
      f.stoppedAt = Date.now();
      f.childHash = null; // token revoked; re-pair needs a fresh code
      f.updatedAt = Date.now();
      famEvent(f, 'stopped', 'اشتراک‌گذاری از تلفن پسر متوقف شد');
      return sendJson(res, 200, { ok: true });
    }
    return fail(res, 404, 'not-found');
  }

  // Amora dating app (King, 2026-12-31): SEPARATE from S+ messaging.
  // Adults only (18+ enforced at signup), email+password (scrypt via
  // hashPassword), hashed session tokens, like/pass -> mutual match,
  // chat only between matches, block/report. No fake profiles.
  // Persistence: own namespaced Upstash key `dating:db:v1` when the same
  // UPSTASH env vars are configured (never reads/writes the S+ snapshot
  // key); otherwise in-memory only (accounts reset on restart). If the
  // remote load fails, remote writes stay blocked so a possibly-empty
  // memory state can never overwrite the real dating DB.
  if (url.pathname.startsWith('/api/dating/')) {
    if (!globalThis.__dating) {
      globalThis.__dating = {
        users: [], likes: [], passes: [], blocks: [], reports: [],
        messages: [], sessions: [], calls: [],
        loaded: false, loadPromise: null, remoteBlocked: false, saveTimer: null,
      };
    }
    const D = globalThis.__dating;
    const dClean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
    const dRedisUrl = String(process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
    const dRedisToken = String(process.env.UPSTASH_REDIS_REST_TOKEN || '');
    const dRedisKey = process.env.DATING_REDIS_KEY || 'dating:db:v1';
    const dRemote = Boolean(dRedisUrl && dRedisToken);
    const dCmd = async (command) => {
      const r = await fetch(dRedisUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${dRedisToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(command),
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
      });
      if (!r.ok) throw new Error(`dating redis HTTP ${r.status}`);
      const j = await r.json();
      if (j && j.error) throw new Error(`dating redis: ${j.error}`);
      return j ? j.result : null;
    };
    if (!D.loaded) {
      if (!D.loadPromise) {
        D.loadPromise = (async () => {
          if (dRemote) {
            try {
              const raw = await dCmd(['GET', dRedisKey]);
              if (typeof raw === 'string' && raw) {
                const parsed = JSON.parse(raw);
                for (const k of ['users', 'likes', 'passes', 'blocks', 'reports', 'messages', 'sessions']) {
                  if (Array.isArray(parsed[k])) D[k] = parsed[k];
                }
              }
            } catch (err) {
              D.remoteBlocked = true;
              console.error('[dating] remote load failed, writes blocked:', err.message);
            }
          }
          D.loaded = true;
        })();
      }
      await D.loadPromise;
    }
    const dSave = () => {
      if (!dRemote || D.remoteBlocked || D.saveTimer) return;
      D.saveTimer = setTimeout(async () => {
        D.saveTimer = null;
        try {
          const snap = JSON.stringify({
            users: D.users, likes: D.likes, passes: D.passes, blocks: D.blocks,
            reports: D.reports.slice(-500), messages: D.messages.slice(-5000),
            sessions: D.sessions.filter((s) => s.expiresAt > Date.now()),
          });
          if (snap.length > 8 * 1024 * 1024) { console.error('[dating] snapshot too large, not saved'); return; }
          await dCmd(['SET', dRedisKey, snap]);
        } catch (err) { console.error('[dating] save failed:', err.message); }
      }, 3000);
      if (D.saveTimer.unref) D.saveTimer.unref();
    };
    const dPublic = (u) => ({
      id: u.id, name: u.name, age: u.age, gender: u.gender,
      lookingFor: u.lookingFor, city: u.city, country: u.country,
      bio: u.bio, interests: u.interests,
      photoBase64: u.photoBase64 || null,
      photoMime: u.photoBase64 ? (u.photoMime || 'image/jpeg') : null,
      lang: u.lang, createdAt: u.createdAt,
    });
    const dBearer = () => {
      const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
      return m ? m[1].trim() : '';
    };
    const dMe = () => {
      const h = tokenHash(dBearer());
      const s = D.sessions.find((x) => x.tokenHash === h && x.expiresAt > Date.now());
      return s ? D.users.find((u) => u.id === s.userId) || null : null;
    };
    const dIssue = (u) => {
      const token = crypto.randomBytes(32).toString('base64url');
      D.sessions = D.sessions.filter((x) => x.expiresAt > Date.now());
      const mine = D.sessions.filter((x) => x.userId === u.id);
      if (mine.length >= 5) {
        const drop = new Set(mine.slice(0, mine.length - 4));
        D.sessions = D.sessions.filter((x) => !drop.has(x));
      }
      D.sessions.push({ tokenHash: tokenHash(token), userId: u.id, expiresAt: Date.now() + 30 * 24 * 3600 * 1000 });
      dSave();
      return token;
    };
    const dBlocked = (a, b) => D.blocks.some((x) =>
      (x.blockerId === a && x.blockedId === b) || (x.blockerId === b && x.blockedId === a));
    const dMatched = (a, b) =>
      D.likes.some((x) => x.fromId === a && x.toId === b) &&
      D.likes.some((x) => x.fromId === b && x.toId === a) && !dBlocked(a, b);
    // Amora Premium (King, 2026-12-31): $5/month via PayPal. Discover/
    // like/match free; each user gets 10 free SENT chat messages total,
    // then sending needs premium; STARTING a voice call needs premium
    // (receiver can read/answer free so matches are not dead). PayPal is
    // not available in Afghanistan; King plans Dubai (UAE eligible), so
    // checkout activates only when PAYPAL_CLIENT_ID/SECRET/PLAN_ID env are
    // set. Until then paywall says payment is not active; no fake unlock.
    const dPremium = (u) => Boolean(u && u.premiumUntil && u.premiumUntil > Date.now());
    const D_FREE_MESSAGES = 10;
    const dFreeUsed = (u) => {
      if (!Number.isFinite(u.freeMessagesUsed)) {
        // migrate existing users: count messages they already sent
        u.freeMessagesUsed = Math.min(D_FREE_MESSAGES,
          D.messages.filter((m) => m.fromId === u.id).length);
      }
      return u.freeMessagesUsed;
    };
    const dFreeRemaining = (u) => dPremium(u) ? null
      : Math.max(0, D_FREE_MESSAGES - dFreeUsed(u));
    const dPaypal = () => {
      const id = String(process.env.PAYPAL_CLIENT_ID || '');
      const secret = String(process.env.PAYPAL_CLIENT_SECRET || '');
      const plan = String(process.env.PAYPAL_PLAN_ID || '');
      const live = String(process.env.PAYPAL_ENV || 'sandbox').toLowerCase() === 'live';
      return { configured: Boolean(id && secret && plan), id, secret, plan,
        base: live ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com',
        webhookId: String(process.env.PAYPAL_WEBHOOK_ID || '') };
    };
    const dPaypalToken = async (pp) => {
      const r = await fetch(`${pp.base}/v1/oauth2/token`, {
        method: 'POST',
        headers: { Authorization: 'Basic ' + Buffer.from(`${pp.id}:${pp.secret}`).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
      });
      if (!r.ok) throw new Error(`paypal auth ${r.status}`);
      const j = await r.json();
      return j.access_token;
    };
    const dGrantPremium = (u, untilMs, subId) => {
      u.premiumUntil = Math.max(u.premiumUntil || 0, untilMs || (Date.now() + 30 * 24 * 3600 * 1000));
      if (subId) u.paypalSubscriptionId = subId;
      u.updatedAt = Date.now();
      dSave();
    };
    // Test-only premium: emails listed in DATING_TEST_PREMIUM_EMAILS env
    // (unset in production) get premium on register/login. No in-app code.
    const dTestPremium = (u) => {
      const list = String(process.env.DATING_TEST_PREMIUM_EMAILS || '')
        .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
      if (list.includes(u.email)) dGrantPremium(u, Date.now() + 30 * 24 * 3600 * 1000, null);
    };
    const dSelf = (u) => ({ ...dPublic(u), email: u.email,
      premium: dPremium(u), premiumUntil: u.premiumUntil || null,
      freeMessagesTotal: D_FREE_MESSAGES, freeMessagesRemaining: dFreeRemaining(u) });
    const dCleanCalls = () => {
      const now = Date.now();
      D.calls = (D.calls || []).filter((c) =>
        (c.status === 'ringing' && now - c.createdAt < 90 * 1000) ||
        (c.status === 'active' && now - c.createdAt < 2 * 3600 * 1000));
    };
    const dAge = (body) => {
      if (body.dob) {
        const d = new Date(String(body.dob));
        if (Number.isNaN(d.getTime())) return null;
        const now = new Date();
        let age = now.getUTCFullYear() - d.getUTCFullYear();
        const m = now.getUTCMonth() - d.getUTCMonth();
        if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) age--;
        return age;
      }
      const a = Math.round(Number(body.age));
      return Number.isFinite(a) ? a : null;
    };
    const dProfileFields = (body, base) => {
      const genders = ['female', 'male', 'other'];
      const looking = ['female', 'male', 'everyone'];
      const langs = ['en', 'ar', 'es', 'pt', 'tr'];
      const out = { ...(base || {}) };
      if (body.name !== undefined) out.name = dClean(body.name, 60);
      if (body.gender !== undefined) out.gender = genders.includes(body.gender) ? body.gender : null;
      if (body.lookingFor !== undefined) out.lookingFor = looking.includes(body.lookingFor) ? body.lookingFor : null;
      if (body.city !== undefined) out.city = dClean(body.city, 80);
      if (body.country !== undefined) out.country = dClean(body.country, 80);
      if (body.bio !== undefined) out.bio = dClean(body.bio, 500);
      if (body.lang !== undefined) out.lang = langs.includes(body.lang) ? body.lang : 'en';
      if (body.interests !== undefined) {
        out.interests = (Array.isArray(body.interests) ? body.interests : String(body.interests || '').split(','))
          .map((x) => dClean(x, 40)).filter(Boolean).slice(0, 10);
      }
      if (body.photoBase64 !== undefined) {
        if (!body.photoBase64) { out.photoBase64 = null; out.photoMime = null; }
        else {
          const parsed = parseMedia('image', { mediaBase64: body.photoBase64, mediaMime: body.photoMime || 'image/jpeg' }, 150 * 1024);
          if (parsed.error) return { error: parsed.error };
          out.photoBase64 = parsed.mediaBase64; out.photoMime = parsed.mediaMime;
        }
      }
      return out;
    };

    if (route === 'GET /api/dating/paypal/return') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<body style="font-family:sans-serif;text-align:center;padding:40px">'
        + '<h2>\u2764 Amora Premium</h2><p>Return to the Amora app and tap '
        + '\u201cI paid \u2014 check\u201d to activate your subscription.</p></body>');
    }
    if (route === 'POST /api/dating/paypal/webhook') {
      const pp = dPaypal();
      if (!pp.configured) return fail(res, 503, 'payment-not-active');
      const body = await readBody(req);
      try {
        if (pp.webhookId) {
          const tok = await dPaypalToken(pp);
          const vr = await fetch(`${pp.base}/v1/notifications/verify-webhook-signature`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              auth_algo: req.headers['paypal-auth-algo'],
              cert_url: req.headers['paypal-cert-url'],
              transmission_id: req.headers['paypal-transmission-id'],
              transmission_sig: req.headers['paypal-transmission-sig'],
              transmission_time: req.headers['paypal-transmission-time'],
              webhook_id: pp.webhookId, webhook_event: body,
            }),
            signal: AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined,
          });
          const vj = await vr.json().catch(() => ({}));
          if (!vr.ok || vj.verification_status !== 'SUCCESS') return fail(res, 400, 'bad-signature');
        }
        const type = String(body.event_type || '');
        const resource = body.resource || {};
        const subId = resource.id || resource.billing_agreement_id || '';
        const user = D.users.find((u) => u.paypalSubscriptionId === subId)
          || D.users.find((u) => u.id === resource.custom_id);
        if (user) {
          if (type === 'BILLING.SUBSCRIPTION.ACTIVATED' || type === 'PAYMENT.SALE.COMPLETED') {
            const next = resource.billing_info && resource.billing_info.next_billing_time
              ? Date.parse(resource.billing_info.next_billing_time) : NaN;
            dGrantPremium(user, Number.isFinite(next) ? next : Date.now() + 30 * 24 * 3600 * 1000, subId);
          } else if (['BILLING.SUBSCRIPTION.CANCELLED', 'BILLING.SUBSCRIPTION.SUSPENDED',
              'BILLING.SUBSCRIPTION.EXPIRED'].includes(type)) {
            // Keep access until already-paid period ends; stop renewals.
            user.paypalSubscriptionId = subId || user.paypalSubscriptionId;
            dSave();
          }
        }
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        console.error('[dating] paypal webhook failed:', err.message);
        return fail(res, 502, 'paypal-error');
      }
    }
    if (route === 'POST /api/dating/register') {
      if (rateLimited(`dating-auth:${clientIp(req)}`, 30, 15 * 60 * 1000)) return fail(res, 429, 'rate-limited');
      const body = await readBody(req);
      const email = normEmail(body.email);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!EMAIL_RE.test(email)) return fail(res, 400, 'bad-email');
      if (password.length < 8 || password.length > 200) return fail(res, 400, 'weak-password');
      if (body.adultConfirm !== true) return fail(res, 400, 'adult-confirm-required');
      const age = dAge(body);
      if (age === null || age < 18) return fail(res, 403, 'adults-only');
      if (age > 99) return fail(res, 400, 'bad-age');
      if (D.users.some((u) => u.email === email)) return fail(res, 409, 'email-taken');
      if (D.users.length >= 2000) return fail(res, 429, 'busy');
      const fields = dProfileFields(body, { bio: '', interests: [], city: '', country: '', lang: 'en', photoBase64: null, photoMime: null });
      if (fields.error) return fail(res, 400, fields.error);
      if (!fields.name || !fields.gender || !fields.lookingFor) return fail(res, 400, 'profile-incomplete');
      const user = {
        id: crypto.randomUUID(), email, age,
        passwordHash: await hashPassword(password),
        ...fields, createdAt: Date.now(), updatedAt: Date.now(),
      };
      D.users.push(user);
      dTestPremium(user);
      const token = dIssue(user);
      dSave();
      return sendJson(res, 201, { ok: true, token, user: dSelf(user) });
    }
    if (route === 'POST /api/dating/login') {
      if (rateLimited(`dating-auth:${clientIp(req)}`, 30, 15 * 60 * 1000)) return fail(res, 429, 'rate-limited');
      const body = await readBody(req);
      const email = normEmail(body.email);
      const password = typeof body.password === 'string' ? body.password : '';
      const user = D.users.find((u) => u.email === email);
      const ok = user
        ? await verifyPassword(password, user.passwordHash)
        : await verifyPassword(password, `${'00'.repeat(16)}:${'00'.repeat(64)}`);
      if (!user || !ok) return fail(res, 401, 'bad-credentials');
      dTestPremium(user);
      const token = dIssue(user);
      return sendJson(res, 200, { ok: true, token, user: dSelf(user) });
    }
    const me = dMe();
    if (!me) return fail(res, 401, 'unauthorized');

    if (route === 'GET /api/dating/me') {
      return sendJson(res, 200, { ok: true, user: dSelf(me) });
    }
    if (route === 'POST /api/dating/profile') {
      const body = await readBody(req);
      if (body.age !== undefined || body.dob !== undefined) {
        const age = dAge(body);
        if (age === null || age < 18 || age > 99) return fail(res, 403, 'adults-only');
        me.age = age;
      }
      const fields = dProfileFields(body, me);
      if (fields.error) return fail(res, 400, fields.error);
      if (!fields.name || !fields.gender || !fields.lookingFor) return fail(res, 400, 'profile-incomplete');
      Object.assign(me, fields, { updatedAt: Date.now() });
      dSave();
      return sendJson(res, 200, { ok: true, user: dSelf(me) });
    }
    if (route === 'GET /api/dating/discover') {
      const swiped = new Set([
        ...D.likes.filter((x) => x.fromId === me.id).map((x) => x.toId),
        ...D.passes.filter((x) => x.fromId === me.id).map((x) => x.toId),
      ]);
      const profiles = D.users
        .filter((u) => u.id !== me.id && !/@(example\.com|test\.example)$/.test(u.email || '') && !swiped.has(u.id) && !dBlocked(me.id, u.id))
        .filter((u) => me.lookingFor === 'everyone' || u.gender === me.lookingFor || u.gender === 'other')
        .filter((u) => u.lookingFor === 'everyone' || u.lookingFor === me.gender || me.gender === 'other')
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 50)
        .map(dPublic);
      return sendJson(res, 200, { ok: true, profiles });
    }
    if (route === 'POST /api/dating/swipe') {
      if (rateLimited(`dating-swipe:${me.id}`, 300, 60 * 60 * 1000)) return fail(res, 429, 'rate-limited');
      const body = await readBody(req);
      const target = D.users.find((u) => u.id === String(body.userId || ''));
      if (!target || target.id === me.id) return fail(res, 404, 'user-not-found');
      if (dBlocked(me.id, target.id)) return fail(res, 403, 'blocked');
      if (body.action === 'like') {
        if (!D.likes.some((x) => x.fromId === me.id && x.toId === target.id)) {
          D.likes.push({ fromId: me.id, toId: target.id, time: Date.now() });
        }
        D.passes = D.passes.filter((x) => !(x.fromId === me.id && x.toId === target.id));
      } else if (body.action === 'pass') {
        if (!D.passes.some((x) => x.fromId === me.id && x.toId === target.id)) {
          D.passes.push({ fromId: me.id, toId: target.id, time: Date.now() });
        }
      } else return fail(res, 400, 'bad-action');
      dSave();
      return sendJson(res, 200, { ok: true, match: dMatched(me.id, target.id) });
    }
    if (route === 'GET /api/dating/matches') {
      const matches = D.users
        .filter((u) => u.id !== me.id && !/@(example\.com|test\.example)$/.test(u.email || '') && dMatched(me.id, u.id))
        .map((u) => {
          const msgs = D.messages.filter((m) =>
            (m.fromId === me.id && m.toId === u.id) || (m.fromId === u.id && m.toId === me.id));
          const last = msgs.length ? msgs[msgs.length - 1] : null;
          return { user: dPublic(u), lastMessage: last ? { text: last.text, time: last.time, fromMe: last.fromId === me.id } : null };
        })
        .sort((a, b) => ((b.lastMessage || {}).time || 0) - ((a.lastMessage || {}).time || 0));
      return sendJson(res, 200, { ok: true, matches });
    }
    if (route === 'GET /api/dating/messages') {
      const otherId = url.searchParams.get('userId') || '';
      const other = D.users.find((u) => u.id === otherId);
      if (!other) return fail(res, 404, 'user-not-found');
      if (!dMatched(me.id, other.id)) return fail(res, 403, 'not-matched');
      const messages = D.messages
        .filter((m) => (m.fromId === me.id && m.toId === other.id) || (m.fromId === other.id && m.toId === me.id))
        .slice(-200)
        .map((m) => ({ id: m.id, fromMe: m.fromId === me.id, text: m.text, time: m.time }));
      return sendJson(res, 200, { ok: true, messages, premium: dPremium(me),
        freeMessagesTotal: D_FREE_MESSAGES, freeMessagesRemaining: dFreeRemaining(me) });
    }
    if (route === 'POST /api/dating/messages') {
      if (rateLimited(`dating-msg:${me.id}`, 120, 60 * 1000)) return fail(res, 429, 'rate-limited');
      const body = await readBody(req);
      const other = D.users.find((u) => u.id === String(body.userId || ''));
      if (!other) return fail(res, 404, 'user-not-found');
      if (!dMatched(me.id, other.id)) return fail(res, 403, 'not-matched');
      const text = dClean(body.text, 2000);
      if (!text) return fail(res, 400, 'empty-message');
      if (!dPremium(me) && dFreeUsed(me) >= D_FREE_MESSAGES) {
        return sendJson(res, 402, { error: 'premium-required',
          freeMessagesTotal: D_FREE_MESSAGES, freeMessagesRemaining: 0 });
      }
      const msg = { id: crypto.randomUUID(), fromId: me.id, toId: other.id, text, time: Date.now() };
      D.messages.push(msg);
      if (D.messages.length > 20000) D.messages = D.messages.slice(-20000);
      if (!dPremium(me)) me.freeMessagesUsed = dFreeUsed(me) + 1;
      dSave();
      return sendJson(res, 201, { ok: true, message: { id: msg.id, fromMe: true, text, time: msg.time },
        premium: dPremium(me), freeMessagesTotal: D_FREE_MESSAGES,
        freeMessagesRemaining: dFreeRemaining(me) });
    }
    if (route === 'GET /api/dating/premium') {
      return sendJson(res, 200, { ok: true, premium: dPremium(me),
        premiumUntil: me.premiumUntil || null, priceUsd: 5,
        freeMessagesTotal: D_FREE_MESSAGES, freeMessagesRemaining: dFreeRemaining(me),
        paypalConfigured: dPaypal().configured });
    }
    if (route === 'POST /api/dating/paypal/create-subscription') {
      const pp = dPaypal();
      if (!pp.configured) return fail(res, 503, 'payment-not-active');
      try {
        const tok = await dPaypalToken(pp);
        const origin = `https://${req.headers.host}`;
        const r = await fetch(`${pp.base}/v1/billing/subscriptions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ plan_id: pp.plan, custom_id: me.id,
            application_context: { brand_name: 'Amora Premium', user_action: 'SUBSCRIBE_NOW',
              return_url: `${origin}/api/dating/paypal/return`,
              cancel_url: `${origin}/api/dating/paypal/return` } }),
          signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.id) return fail(res, 502, 'paypal-error');
        const approve = (j.links || []).find((l) => l.rel === 'approve');
        me.pendingPaypalSubscriptionId = j.id; dSave();
        return sendJson(res, 200, { ok: true, subscriptionId: j.id,
          approveUrl: approve ? approve.href : null });
      } catch (err) {
        console.error('[dating] paypal create failed:', err.message);
        return fail(res, 502, 'paypal-error');
      }
    }
    if (route === 'POST /api/dating/paypal/verify') {
      const pp = dPaypal();
      if (!pp.configured) return fail(res, 503, 'payment-not-active');
      const body = await readBody(req);
      const subId = dClean(body.subscriptionId || me.pendingPaypalSubscriptionId || '', 80);
      if (!subId) return fail(res, 400, 'no-subscription');
      try {
        const tok = await dPaypalToken(pp);
        const r = await fetch(`${pp.base}/v1/billing/subscriptions/${encodeURIComponent(subId)}`, {
          headers: { Authorization: `Bearer ${tok}` },
          signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return fail(res, 502, 'paypal-error');
        if (j.plan_id !== pp.plan || (j.custom_id && j.custom_id !== me.id)) {
          return fail(res, 403, 'subscription-mismatch');
        }
        if (j.status !== 'ACTIVE') {
          return sendJson(res, 200, { ok: true, premium: dPremium(me),
            premiumUntil: me.premiumUntil || null, status: j.status || 'unknown' });
        }
        const next = j.billing_info && j.billing_info.next_billing_time
          ? Date.parse(j.billing_info.next_billing_time) : NaN;
        dGrantPremium(me, Number.isFinite(next) ? next : Date.now() + 30 * 24 * 3600 * 1000, subId);
        return sendJson(res, 200, { ok: true, premium: true,
          premiumUntil: me.premiumUntil, status: j.status });
      } catch (err) {
        console.error('[dating] paypal verify failed:', err.message);
        return fail(res, 502, 'paypal-error');
      }
    }
    if (route === 'POST /api/dating/calls') {
      if (!dPremium(me)) return fail(res, 402, 'premium-required');
      if (rateLimited(`dating-call:${me.id}`, 30, 60 * 60 * 1000)) return fail(res, 429, 'rate-limited');
      const body = await readBody(req);
      const other = D.users.find((u) => u.id === String(body.userId || ''));
      if (!other || other.id === me.id) return fail(res, 404, 'user-not-found');
      if (!dMatched(me.id, other.id)) return fail(res, 403, 'not-matched');
      const offer = String(body.offer || '').replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '').slice(0, 30000);
      if (!offer) return fail(res, 400, 'no-offer');
      dCleanCalls();
      D.calls = D.calls.filter((c) => !(c.fromId === me.id && c.toId === other.id && c.status === 'ringing'));
      const call = { id: crypto.randomUUID(), fromId: me.id, toId: other.id,
        offer, answer: null, status: 'ringing', createdAt: Date.now(),
        candidates: [] };
      D.calls.push(call);
      return sendJson(res, 201, { ok: true, callId: call.id, status: call.status });
    }
    if (route === 'GET /api/dating/calls') {
      dCleanCalls();
      const mine = D.calls
        .filter((c) => c.fromId === me.id || c.toId === me.id)
        .map((c) => ({ id: c.id, fromId: c.fromId, toId: c.toId,
          incoming: c.toId === me.id, status: c.status,
          offer: c.toId === me.id ? c.offer : undefined,
          answer: c.fromId === me.id ? c.answer : undefined,
          fromName: (D.users.find((u) => u.id === c.fromId) || {}).name || '',
          createdAt: c.createdAt,
          candidates: c.candidates.filter((x) => x.fromId !== me.id)
            .map((x) => x.candidate) }));
      return sendJson(res, 200, { ok: true, calls: mine });
    }
    if (route === 'POST /api/dating/calls/action') {
      const body = await readBody(req);
      dCleanCalls();
      const call = D.calls.find((c) => c.id === String(body.callId || ''));
      if (!call || (call.fromId !== me.id && call.toId !== me.id)) return fail(res, 404, 'call-not-found');
      if (body.action === 'accept') {
        if (call.toId !== me.id) return fail(res, 403, 'not-receiver');
        const answer = String(body.answer || '').replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '').slice(0, 30000);
        if (!answer) return fail(res, 400, 'no-answer');
        call.answer = answer; call.status = 'active';
      } else if (body.action === 'reject' || body.action === 'end') {
        call.status = 'ended';
        D.calls = D.calls.filter((c) => c.id !== call.id);
        return sendJson(res, 200, { ok: true, status: 'ended' });
      } else return fail(res, 400, 'bad-action');
      return sendJson(res, 200, { ok: true, status: call.status });
    }
    if (route === 'POST /api/dating/calls/candidate') {
      const body = await readBody(req);
      dCleanCalls();
      const call = D.calls.find((c) => c.id === String(body.callId || ''));
      if (!call || (call.fromId !== me.id && call.toId !== me.id)) return fail(res, 404, 'call-not-found');
      const candidate = String(body.candidate || '').replace(/[^\x09\x0a\x0d\x20-\x7e]/g, '').slice(0, 2000);
      if (!candidate) return fail(res, 400, 'no-candidate');
      if (call.candidates.length < 100) call.candidates.push({ fromId: me.id, candidate });
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/dating/block') {
      const body = await readBody(req);
      const other = D.users.find((u) => u.id === String(body.userId || ''));
      if (!other || other.id === me.id) return fail(res, 404, 'user-not-found');
      if (!D.blocks.some((x) => x.blockerId === me.id && x.blockedId === other.id)) {
        D.blocks.push({ blockerId: me.id, blockedId: other.id, time: Date.now() });
      }
      D.calls = (D.calls || []).filter((c) =>
        !((c.fromId === me.id && c.toId === other.id) || (c.fromId === other.id && c.toId === me.id)));
      dSave();
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/dating/report') {
      if (rateLimited(`dating-report:${me.id}`, 30, 60 * 60 * 1000)) return fail(res, 429, 'rate-limited');
      const body = await readBody(req);
      const other = D.users.find((u) => u.id === String(body.userId || ''));
      if (!other || other.id === me.id) return fail(res, 404, 'user-not-found');
      D.reports.push({
        id: crypto.randomUUID(), reporterId: me.id, reportedId: other.id,
        reason: dClean(body.reason, 500), time: Date.now(),
      });
      if (body.block === true &&
          !D.blocks.some((x) => x.blockerId === me.id && x.blockedId === other.id)) {
        D.blocks.push({ blockerId: me.id, blockedId: other.id, time: Date.now() });
      }
      dSave();
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/dating/logout') {
      const h = tokenHash(dBearer());
      D.sessions = D.sessions.filter((x) => x.tokenHash !== h);
      dSave();
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/dating/delete-account') {
      D.users = D.users.filter((u) => u.id !== me.id);
      D.likes = D.likes.filter((x) => x.fromId !== me.id && x.toId !== me.id);
      D.passes = D.passes.filter((x) => x.fromId !== me.id && x.toId !== me.id);
      D.blocks = D.blocks.filter((x) => x.blockerId !== me.id && x.blockedId !== me.id);
      D.messages = D.messages.filter((m) => m.fromId !== me.id && m.toId !== me.id);
      D.sessions = D.sessions.filter((x) => x.userId !== me.id);
      D.calls = (D.calls || []).filter((c) => c.fromId !== me.id && c.toId !== me.id);
      dSave();
      return sendJson(res, 200, { ok: true });
    }
    return fail(res, 404, 'not-found');
  }

  // Consent-based location tracker (King, 2026-12-24): person explicitly
  // shares with a 6-digit code and can stop anytime. In-memory only,
  // entries expire after 12 hours. No phone-number lookup.
  if (!globalThis.__tracker) globalThis.__tracker = new Map();
  if (route === 'POST /api/tracker/publish') {
    const body = await readBody(req);
    const code = String(body.code || '');
    if (!/^\d{6}$/.test(code)) return sendJson(res, 400, { error: 'code' });
    const entry = { name: String(body.name || 'بدون نام').slice(0, 60), phone: String(body.phone || '').replace(/[^0-9+]/g, '').slice(0, 20), lat: Number(body.lat), lon: Number(body.lon), acc: Number(body.acc) || 0, sharing: body.sharing !== false, time: Date.now() };
    if (!globalThis.__tracker.has(code)) globalThis.__tracker.set(code, new Map());
    globalThis.__tracker.get(code).set(entry.name, entry);
    return sendJson(res, 200, { ok: true });
  }
  if (route === 'GET /api/tracker/list') {
    const code = url.searchParams.get('code') || '';
    const m = globalThis.__tracker.get(code);
    const now = Date.now();
    const items = m ? [...m.values()].filter((e) => now - e.time < 12 * 3600 * 1000) : [];
    return sendJson(res, 200, { ok: true, items });
  }

  // SPlusCoin test wallet (King, 2026-12-25): 8-digit account numbers,
  // server-side test balances so transfers reach the other account.
  // Test coins only, no real money. In-memory (resets on redeploy).
  if (!globalThis.__coin) globalThis.__coin = new Map();
  const coinAcct = (id) => {
    if (!globalThis.__coin.has(id)) globalThis.__coin.set(id, { balance: 1000, history: ['\u2022 1000 test coins received'] });
    return globalThis.__coin.get(id);
  };
  if (route === 'POST /api/coin/open') {
    const body = await readBody(req); const id = String(body.id || '');
    if (!/^\d{8}$/.test(id)) return sendJson(res, 400, { error: 'id' });
    const a = coinAcct(id); return sendJson(res, 200, { ok: true, id, balance: a.balance, history: a.history.slice(0, 30) });
  }
  if (route === 'GET /api/coin/balance') {
    const id = url.searchParams.get('id') || '';
    if (!/^\d{8}$/.test(id)) return sendJson(res, 400, { error: 'id' });
    const a = coinAcct(id); return sendJson(res, 200, { ok: true, id, balance: a.balance, history: a.history.slice(0, 30) });
  }
  if (route === 'POST /api/coin/send') {
    const body = await readBody(req);
    const from = String(body.from || ''), to = String(body.to || ''), amount = Number(body.amount);
    if (!/^\d{8}$/.test(from) || !/^\d{8}$/.test(to) || from === to) return sendJson(res, 400, { error: 'id' });
    if (!isFinite(amount) || amount <= 0) return sendJson(res, 400, { error: 'amount' });
    const a = coinAcct(from), b = coinAcct(to);
    if (amount > a.balance) return sendJson(res, 400, { error: 'balance' });
    a.balance -= amount; b.balance += amount;
    a.history.unshift('\u2022 Sent ' + amount + ' SPC to ' + to);
    b.history.unshift('\u2022 Received ' + amount + ' SPC from ' + from);
    return sendJson(res, 200, { ok: true, balance: a.balance, history: a.history.slice(0, 30) });
  }

  // What signup options this server can actually deliver codes for, so
  // the app never promises an SMS/email code it cannot send.
  if (route === 'GET /api/auth-options') {
    return sendJson(res, 200, {
      emailSignup: true,
      emailCode: EMAIL_CFG.enabled,
      // v2.16: phone signup removed (King's decision); email only.
      phoneSignup: false,
      phoneCode: false,
      // v2.23 social login: true only when the free provider app keys
      // are set on the server (see SOCIAL-LOGIN-FA.md).
      googleLogin: oauth.configured('google'),
      facebookLogin: oauth.configured('facebook'),
    });
  }

  // --- v2.23 social login: browser flow, returns to splus://auth ---
  const socialMatch = /^\/auth\/(google|facebook)\/(start|callback)$/
    .exec(url.pathname);
  if (req.method === 'GET' && socialMatch) {
    const [, provider, step] = socialMatch;
    const backToApp = (params) => {
      res.writeHead(302, {
        Location: `splus://auth?${new URLSearchParams(params).toString()}`,
        'Cache-Control': 'no-store',
      });
      res.end();
    };
    if (!oauth.configured(provider)) {
      return sendJson(res, 503, {
        error: `${provider} login is not configured on this server`,
        errorCode: 'SOCIAL_NOT_CONFIGURED',
        messageFa: 'ورود با این حساب هنوز روی سرور فعال نشده است؛ با ایمیل وارد شو.',
      });
    }
    if (step === 'start') {
      res.writeHead(302, {
        Location: oauth.authorizeUrl(provider),
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    // callback
    if (url.searchParams.get('error')) {
      return backToApp({ error: 'cancelled', provider });
    }
    const code = url.searchParams.get('code') || '';
    if (!code || !oauth.checkState(provider, url.searchParams.get('state'))) {
      return backToApp({ error: 'invalid_state', provider });
    }
    try {
      const profile = await oauth.fetchProfile(provider, code);
      const user = await upsertSocialUser(provider, profile);
      user.lastSeen = Date.now();
      await store.save();
      return backToApp({ code: newSocialCode(user), provider });
    } catch (err) {
      console.error(`[oauth] ${provider} callback failed: ${err.message}`);
      return backToApp({ error: 'provider_failed', provider });
    }
  }

  // --- auth endpoints (rate limited) ---
  if (route === 'POST /api/register' || route === 'POST /api/login' ||
      route === 'POST /api/verify-email' || route === 'POST /api/verify-code' ||
      route === 'POST /api/resend-code' ||
      route === 'POST /api/auth/exchange') {
    const ip = clientIp(req);
    if (rateLimited(`auth:${ip}`, AUTH_RATE_LIMIT, 15 * 60 * 1000)) {
      return fail(res, 429, 'Too many attempts, try again later');
    }
    const body = await readBody(req);
    const email = normEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';

    // v2.23: exchange the one-time social-login code for a session token.
    if (route === 'POST /api/auth/exchange') {
      const code = typeof body.code === 'string' ? body.code : '';
      const entry = code ? socialCodes.get(tokenHash(code)) : null;
      if (entry) socialCodes.delete(tokenHash(code)); // single use
      const user = entry && entry.expiresAt > Date.now()
        ? store.data.users.find((u) => u.id === entry.userId) : null;
      if (!user) return sendJson(res, 401, {
        error: 'Invalid or expired login code',
        errorCode: 'SOCIAL_CODE_INVALID',
        messageFa: 'ورود کامل نشد؛ دوباره دکمه ورود را بزن.',
      });
      user.lastSeen = Date.now();
      const token = await issueToken(user);
      return sendJson(res, 200, { token, user: publicUser(user) });
    }

    if (route === 'POST /api/verify-email' || route === 'POST /api/verify-code') {
      const code = String(body.code ?? '').replace(/\D/g, '');
      const identifier = body.identifier || body.phone || body.email || '';
      const user = findByIdentifier(identifier);
      const invalid = () => sendJson(res, 400, {
        error: 'Invalid or expired code',
        errorCode: 'INVALID_CODE',
        messageFa: 'کد تأیید نادرست یا منقضی شده است. کد جدید درخواست کنید.',
        needsVerification: true, email: user ? user.email : email,
        phone: user ? (user.phone || null) : null,
      });
      if (!user || !needsCode(user) ||
          !user.verification || code.length !== 6) return invalid();
      if (user.verification.expiresAt < Date.now() ||
          user.verification.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
        user.verification = null;
        await store.save();
        return invalid();
      }
      const expected = Buffer.from(user.verification.codeHash, 'hex');
      const actual = Buffer.from(codeHash(user, code), 'hex');
      if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        user.verification.attempts += 1;
        if (user.verification.attempts >= EMAIL_CODE_MAX_ATTEMPTS) user.verification = null;
        await store.save();
        return invalid();
      }
      user.emailVerified = true;
      if (user.phone) user.phoneVerified = true;
      user.verification = null;
      user.lastSeen = Date.now();
      const token = await issueToken(user); // also persists the verified flag
      return sendJson(res, 200, { token, user: publicUser(user) });
    }

    if (route === 'POST /api/resend-code') {
      // Always the same generic response: no account enumeration, and the
      // cooldown silently suppresses extra sends.
      const generic = () => sendJson(res, 200, {
        ok: true, codeSent: 'pending', emailSent: 'pending',
        message: 'If this account is unverified, a code is on its way.',
        messageFa: 'اگر این حساب تأییدنشده باشد، کد در راه است؛ ایمیل را بررسی کن.',
      });
      const identifier = body.identifier || body.phone || body.email || '';
      const user = findByIdentifier(identifier);
      if (!user || !needsCode(user)) return generic();
      const channel = (user.verification && user.verification.channel) ||
        (user.phone && String(user.email).endsWith('@phone.splus')
          ? 'phone' : 'email');
      if (channel === 'phone' ? !SMS_CFG.enabled : !EMAIL_CFG.enabled) {
        return generic();
      }
      if (rateLimited(`resend:${user.email}`, 5, 15 * 60 * 1000)) return generic();
      const last = user.verification ? user.verification.lastSentAt : 0;
      if (Date.now() - last < EMAIL_RESEND_COOLDOWN_MS) return generic();
      const code = newVerificationCode(user, channel);
      await store.save();
      const sent = await queueCodeSend(user, code);
      return sendJson(res, 200, { ok: true, codeSent: sent, emailSent: sent,
        messageFa: sent === true ? 'کد جدید فرستاده شد.'
          : sent === 'pending' ? 'کد در حال فرستاده‌شدن است؛ ایمیل را بررسی کن.'
          : 'ارسال کد ممکن نشد؛ کمی بعد دوباره کوشش کن.' });
    }

    if (route === 'POST /api/register') {
      const province = typeof body.province === 'string' ? body.province.trim() : '';
      const method = body.method === 'phone' || (!body.email && body.phone)
        ? 'phone' : 'email';
      const phone = method === 'phone' ? normPhone(body.phone || '') : '';
      const regEmail = method === 'phone' ? phoneInternalEmail(phone) : email;
      let displayName = method === 'phone' ? phone : emailPrefix(email);
      if (body.displayName !== undefined) {
        const dn = cleanStr(body.displayName);
        if (dn === null || dn.length > 64) return fail(res, 400, 'Invalid displayName');
        if (dn) displayName = dn;
      }
      if (method === 'phone') {
        // v2.16: phone signup disabled; existing accounts can still log in.
        return sendJson(res, 400, {
          error: 'Phone signup is disabled; create an account with email',
          errorCode: 'PHONE_SIGNUP_DISABLED',
          messageFa: 'ساخت حساب با شماره حذف شده است؛ با ایمیل حساب بساز، کد تأیید به ایمیل می‌آید.',
        });
      } else if (!EMAIL_RE.test(email) || email.length > 254) {
        return fail(res, 400, 'Invalid email');
      }
      if (password.length < 8 || password.length > 128) return fail(res, 400, 'Password must be at least 8 characters');
      if (!province || province.length > 64) return fail(res, 400, 'Province is required');
      const taken = () => method === 'phone'
        ? Boolean(findUserByPhone(phone) || findUser(regEmail))
        : Boolean(findUser(email));
      // v2.17: an unverified email account is not a dead end. Re-registering
      // resends a fresh code (respecting cooldown) so the owner can finish
      // verification; the stored password is NOT changed here.
      const existing = method === 'email' ? findUser(email) : null;
      if (existing && needsCode(existing) && EMAIL_CFG.enabled) {
        const v = existing.verification;
        const usable = v && v.expiresAt >= Date.now() &&
          v.attempts < EMAIL_CODE_MAX_ATTEMPTS;
        let sent = 'pending'; // usable code already on its way (cooldown)
        if (!usable || Date.now() - v.lastSentAt >= EMAIL_RESEND_COOLDOWN_MS) {
          const code = newVerificationCode(existing, 'email');
          await store.save();
          sent = await queueCodeSend(existing, code);
        }
        return sendJson(res, 200, {
          needsVerification: true, method: 'email', email,
          emailSent: sent, codeSent: sent, existingUnverified: true,
          messageFa: 'این ایمیل قبلاً ثبت شده ولی تأیید نشده است؛ کد تأیید را وارد کن.',
        });
      }
      if (taken()) return sendJson(res, 409, {
        error: method === 'phone' ? 'Phone already registered' : 'Email already registered',
        errorCode: 'ALREADY_REGISTERED',
        messageFa: method === 'phone'
          ? 'این شماره قبلاً ثبت شده است؛ وارد شو.'
          : 'این ایمیل قبلاً ثبت شده است؛ وارد شو.',
      });
      const passwordHash = await hashPassword(password);
      // Re-check after the await: two concurrent registrations with the
      // same identifier must not both create accounts.
      if (taken()) return fail(res, 409, 'Already registered');
      const user = {
        id: crypto.randomUUID(), splusId: newSplusId(),
        email: regEmail, phone: phone || null,
        phoneVerified: method !== 'phone',
        province, displayName,
        online: false, lastSeen: Date.now(),
        passwordHash, createdAt: Date.now(),
        avatarBase64: null, avatarMime: null, avatarUpdatedAt: null,
        emailVerified: method === 'phone' ? true : !EMAIL_CFG.enabled,
        verification: null,
      };
      store.data.users.push(user);
      if (method === 'phone' || EMAIL_CFG.enabled) {
        const code = newVerificationCode(user, method);
        await store.save();
        const sent = await queueCodeSend(user, code);
        return sendJson(res, 201, {
          needsVerification: true, method,
          email: regEmail, phone: phone || null,
          emailSent: method === 'email' ? sent : undefined,
          smsSent: method === 'phone' ? sent : undefined,
          codeSent: sent,
          messageFa: sent === 'pending'
            ? 'کد تأیید در حال فرستاده‌شدن است؛ ایمیل را بررسی کن.'
            : sent
              ? 'کد تأیید فرستاده شد؛ آن را وارد کن تا حساب فعال شود.'
              : 'ارسال کد ممکن نشد؛ «ارسال دوباره کد» را بزن.',
        });
      }
      const token = await issueToken(user);
      return sendJson(res, 201, { token, user: publicUser(user) });
    }

    // login: identifier may be an email or a phone number (+93...).
    const identifier = body.identifier || body.phone || body.email || '';
    const loginUser = findByIdentifier(identifier);
    const lockKey = loginUser ? loginUser.email
      : String(identifier).trim().toLowerCase();
    if (password.length > 128) return fail(res, 401, 'Invalid email or password');
    if (loginLocked(lockKey)) return fail(res, 429, 'Too many failed attempts, try again later');
    const user = loginUser;
    // Verify against a dummy hash when user is absent to avoid timing leaks.
    const ok = user
      ? await verifyPassword(password, user.passwordHash)
      : await verifyPassword(password, `${'00'.repeat(16)}:${'00'.repeat(64)}`);
    if (!user || !ok) {
      recordLoginFailure(lockKey);
      return sendJson(res, 401, {
        error: 'Invalid email or password', errorCode: 'INVALID_CREDENTIALS',
        messageFa: 'ایمیل/شماره یا رمز عبور درست نیست.',
      });
    }
    loginFailures.delete(lockKey);
    if (!isVerified(user)) {
      // Make sure a usable code is on its way: send a fresh one when
      // there is none, it expired/was exhausted, or the resend cooldown
      // has passed. Within the cooldown the previous code stays valid.
      const channel = user.phone &&
        String(user.email).endsWith('@phone.splus') ? 'phone' : 'email';
      let codeSent = 'pending'; // usable code already on its way (cooldown)
      const v = user.verification;
      const usable = v && v.expiresAt >= Date.now() &&
        v.attempts < EMAIL_CODE_MAX_ATTEMPTS;
      if (!usable || Date.now() - v.lastSentAt >= EMAIL_RESEND_COOLDOWN_MS) {
        const code = newVerificationCode(user, channel);
        await store.save();
        codeSent = await queueCodeSend(user, code);
      }
      return sendJson(res, 403, {
        error: channel === 'phone' ? 'Phone not verified' : 'Email not verified',
        errorCode: channel === 'phone' ? 'PHONE_NOT_VERIFIED' : 'EMAIL_NOT_VERIFIED',
        messageFa: channel === 'phone'
          ? 'شماره شما هنوز تأیید نشده است. کد پیامک‌شده را وارد کنید یا کد جدید درخواست کنید.'
          : 'ایمیل شما هنوز تأیید نشده است. کد تأیید را وارد کنید یا کد جدید درخواست کنید.',
        needsVerification: true, method: channel,
        email: user.email, phone: user.phone || null,
        emailSent: channel === 'email' ? codeSent : undefined,
        smsSent: channel === 'phone' ? codeSent : undefined,
        codeSent,
      });
    }
    user.lastSeen = Date.now(); // persisted by issueToken's save
    const token = await issueToken(user);
    return sendJson(res, 200, { token, user: publicUser(user) });
  }

  // --- everything below requires auth ---
  const me = authUser(req);
  const needsAuth = url.pathname.startsWith('/api/');
  if (needsAuth && !me) {
    // Machine-readable so the app can clear the stale session and send the
    // user back to login instead of showing a raw "Unauthorized" in chat.
    return sendJson(res, 401, {
      error: 'Unauthorized',
      errorCode: 'SESSION_EXPIRED',
      messageFa: 'نشست شما تمام شده است؛ دوباره وارد شوید.',
    });
  }
  if (me && !isVerified(me)) {
    const channel = me.phone &&
      String(me.email).endsWith('@phone.splus') ? 'phone' : 'email';
    return sendJson(res, 403, {
      error: channel === 'phone' ? 'Phone not verified' : 'Email not verified',
      errorCode: channel === 'phone' ? 'PHONE_NOT_VERIFIED' : 'EMAIL_NOT_VERIFIED',
      messageFa: channel === 'phone'
        ? 'شماره شما هنوز تأیید نشده است.' : 'ایمیل شما هنوز تأیید نشده است.',
      needsVerification: true, method: channel,
      email: me.email, phone: me.phone || null,
    });
  }
  if (me) touchLastSeen(me); // presence: any authed request counts as seen

  if (route === 'GET /api/me') return sendJson(res, 200, { user: publicUser(me) });

  if (route === 'POST /api/logout') {
    // Revoke exactly the presented token (other devices stay signed in).
    const header = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(header);
    if (m) {
      const h = tokenHash(m[1].trim());
      store.data.sessions = store.data.sessions.filter((x) => x.tokenHash !== h);
      await store.save();
    }
    return sendJson(res, 200, { ok: true });
  }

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
    // v2.11 profile photo: upload (avatarBase64+avatarMime, signature
    // checked, 60KB cap) or remove (removeAvatar:true / avatarBase64:null).
    if (body.removeAvatar === true || body.avatarBase64 === null) {
      me.avatarBase64 = null;
      me.avatarMime = null;
      me.avatarUpdatedAt = null;
      changed = true;
    } else if (body.avatarBase64 !== undefined) {
      const media = parseMedia('image', {
        mediaBase64: body.avatarBase64,
        mediaMime: body.avatarMime || 'image/jpeg',
      }, AVATAR_LIMIT);
      if (media.error) return fail(res, media.status, media.error);
      me.avatarBase64 = media.mediaBase64;
      me.avatarMime = media.mediaMime;
      me.avatarUpdatedAt = Date.now();
      changed = true;
    }
    if (!changed) {
      return fail(res, 400, 'displayName, province or avatar is required');
    }
    await store.save();
    // Let conversation partners / group co-members refresh name+photo
    // live; own other devices too. (Presence-style audience, no strangers.)
    const event = { type: 'profile-updated', user: publicUser(me) };
    for (const email of relatedEmails(me.email)) pushTo(email, event);
    pushTo(me.email, event);
    return sendJson(res, 200, { user: publicUser(me) });
  }

  // v2.11: batch-refresh known contacts' profiles (name/photo/presence)
  // for the chat list, without a directory search per contact.
  if (route === 'GET /api/users/profiles') {
    if (rateLimited(`profiles:${me.email}`, 120, 60 * 1000)) {
      return fail(res, 429, 'Too many requests, slow down');
    }
    const emails = [...new Set(String(url.searchParams.get('emails') || '')
      .split(',').map(normEmail).filter(Boolean))].slice(0, 50);
    if (!emails.length) return fail(res, 400, 'emails query parameter is required');
    const users = emails
      .map((e) => findUser(e))
      .filter((u) => u && isVerified(u) &&
        (u.email === me.email || !isBlocked(me.email, u.email)))
      .map(publicUser);
    return sendJson(res, 200, { users });
  }

  if (route === 'GET /api/users/search') {
    if (rateLimited(`search:${me.email}`, 60, 60 * 1000)) {
      return fail(res, 429, 'Too many searches, slow down');
    }
    const q = url.searchParams.get('q');
    if (q !== null) {
      const needle = q.trim().toLowerCase();
      // Minimum length stops one-letter directory harvesting of all users.
      if (needle.length < 3) return sendJson(res, 200, { users: [] });
      const users = store.data.users
        .filter((u) => u.email !== me.email && isVerified(u) && !isBlocked(me.email, u.email))
        .filter((u) =>
          (!String(u.email).endsWith('@phone.splus') &&
            u.email.toLowerCase().includes(needle)) ||
          (u.phone && (u.phone.includes(needle.replace(/[\s\-()]/g, '')) ||
            u.phone.replace(/\D/g, '') === needle.replace(/\D/g, ''))) ||
          (u.displayName || '').toLowerCase().includes(needle) ||
          (u.splusId || '') === needle.replace(/\D/g, ''))
        .sort((a, b) => {
          const rank = (u) =>
            u.email === needle ? 0
            : u.email.startsWith(needle) || (u.displayName || '').toLowerCase().startsWith(needle) ? 1
            : 2;
          return rank(a) - rank(b) || a.email.localeCompare(b.email);
        })
        .slice(0, SEARCH_MAX)
        .map((u) => { const p = publicUser(u); delete p.lastSeen; return p; });
      return sendJson(res, 200, { users });
    }
    // Backward compat: exact-email (or exact-phone) lookup returning {user}.
    const email = normEmail(url.searchParams.get('email') || '');
    const phoneQ = normPhone(url.searchParams.get('phone') || '');
    if (!email && !phoneQ) return fail(res, 400, 'q or email query parameter is required');
    const user = phoneQ ? findUserByPhone(phoneQ) : findUser(email);
    if (!user || !isVerified(user)) return fail(res, 404, 'User not found');
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (route === 'GET /api/users/by-id') {
    if (rateLimited(`byid:${me.email}`, 60, 60 * 1000)) {
      return fail(res, 429, 'Too many searches, slow down');
    }
    const id = parseSplusQr(url.searchParams.get('qr') ||
      url.searchParams.get('id') || '');
    if (!id) return sendJson(res, 400, {
      error: 'Invalid S+ ID', errorCode: 'INVALID_SPLUS_ID',
      messageFa: 'آیدی S+ باید ۸ رقم باشد.',
    });
    const user = findUserBySplusId(id);
    if (!user || !isVerified(user) || isBlocked(me.email, user.email)) {
      return sendJson(res, 404, {
        error: 'User not found', errorCode: 'USER_NOT_FOUND',
        messageFa: 'کاربری با این آیدی پیدا نشد.',
      });
    }
    const p = publicUser(user); delete p.lastSeen;
    return sendJson(res, 200, { user: p });
  }

  /* Arabzada AI assistant. Real model only, via src/ai.js provider chain.
   * Never canned answers; provider failure returns a Persian error. */
  if (route === 'POST /api/ai/chat') {
    if (rateLimited(`ai:${me.email}`, 30, 60 * 60 * 1000)) {
      return sendJson(res, 429, {
        error: 'AI rate limit', errorCode: 'AI_RATE_LIMIT',
        messageFa: 'Arabzada فعلاً شلوغ است؛ کمی بعد دوباره بپرس.',
      });
    }
    const body = await readBody(req);
    const message = cleanStr(body.message);
    if (!message || message.length > 2000) {
      return fail(res, 400, 'message is required (max 2000 chars)');
    }
    const clientHistory = Array.isArray(body.history) ? body.history.slice(-12)
      .filter((h) => h && (h.role === 'user' || h.role === 'assistant') &&
        typeof h.content === 'string' && h.content.length <= 3000)
      .map((h) => ({ role: h.role, content: h.content })) : [];
    // Per-user conversation memory on the server (last 12 turns), so
    // Arabzada remembers context even after reinstall / on another phone.
    const serverHistory = Array.isArray(me.aiHistory) ? me.aiHistory : [];
    const history = (clientHistory.length >= serverHistory.length
      ? clientHistory : serverHistory).slice(-12);
    const lang = ['fa', 'ps', 'en', 'ar'].includes(body.lang) ? body.lang : 'fa';
    const langName = { fa: 'Persian (Farsi)', ps: 'Pashto', en: 'English', ar: 'Arabic' }[lang];
    const system = 'You are Arabzada, the smart assistant inside the S+ messenger app. '
      + 'Your name is Arabzada; never say you are another AI, model or company. '
      + `Reply in clear, natural ${langName} (match the user's language if they switch). `
      + 'Be genuinely helpful: answer directly first, then explain with short steps or examples when useful. '
      + 'For writing/translation tasks, give the finished text ready to copy. '
      + 'Use the conversation history to remember names, topics and earlier answers. '
      + 'Be accurate: do simple maths carefully step by step; if unsure or information may be outdated, say so honestly instead of guessing. '
      + 'You have no live internet, camera or access to the user\'s chats/files; say so if asked. '
      + 'Keep simple questions short; give detailed answers only when the question needs it. '
      + 'Use simple words a beginner understands, and friendly tone.';
    try {
      let reply = ''; let provider = '';
      if (process.env.AI_MOCK === '1') { // tests only
        reply = 'پاسخ آزمایشی Arabzada: ' + message; provider = 'mock';
      } else {
        // Multi-provider free chain (see src/ai.js): keyed Groq if
        // configured, else Kilo/OVH/LLM7/Pollinations keyless fallbacks
        // with retries, circuit breakers and cache. Real answers only.
        ({ reply, provider } = await askAi({ system, history, message }));
      }
      if (!reply) throw new Error('empty ai reply');
      const cleanReply = reply.slice(0, 8000);
      me.aiHistory = [...history,
        { role: 'user', content: message.slice(0, 3000) },
        { role: 'assistant', content: cleanReply.slice(0, 3000) }].slice(-12);
      schedulePersist(); // Arabzada history: coalesced, not per-chat upload
      return sendJson(res, 200, { reply: cleanReply, provider });
    } catch (err) {
      console.error('[ai] ' + err.message);
      if (err.rateLimited) {
        return sendJson(res, 429, {
          error: 'AI free limit', errorCode: 'AI_RATE_LIMIT',
          messageFa: 'سهمیه رایگان Arabzada فعلاً تمام شده است؛ '
            + 'چند دقیقه بعد دوباره بپرس.',
        });
      }
      return sendJson(res, 502, {
        error: 'AI unavailable', errorCode: 'AI_UNAVAILABLE',
        messageFa: 'Arabzada فعلاً جواب نمی‌دهد؛ اینترنت یا سرویس هوش مصنوعی '
          + 'مشکل دارد. کمی بعد دوباره بپرس.',
      });
    }
  }

  if (route === 'GET /api/ice') {
    const iceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ];
    // Static TURN (e.g. ExpressTURN free): TURN_URLS comma-separated
    // (udp+tcp), or legacy single TURN_URL.
    let turnUrls = (process.env.TURN_URLS || process.env.TURN_URL || '')
      .split(',').map((u) => u.trim()).filter(Boolean);
    // A bare turn: URL defaults to UDP only in native WebRTC; mobile
    // carriers often block UDP, so always offer the TCP variant too.
    // Bare turn: expands to explicit udp+tcp (the bare form is just an
    // implicit-UDP duplicate); dedupe so udp/tcp never repeat.
    turnUrls = [...new Set(turnUrls.flatMap((u) =>
      u.startsWith('turn:') && !u.includes('transport=')
        ? [`${u}?transport=udp`, `${u}?transport=tcp`]
        : [u]))];
    if (turnUrls.length) {
      const turn = { urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls };
      if (process.env.TURN_USERNAME) turn.username = process.env.TURN_USERNAME;
      if (process.env.TURN_CREDENTIAL) turn.credential = process.env.TURN_CREDENTIAL;
      iceServers.push(turn);
    }
    // Dynamic free TURN providers (credentials fetched server-side, cached).
    const dynamic = await dynamicIceServers();
    for (const entry of dynamic) iceServers.push(entry);
    return sendJson(res, 200, { iceServers });
  }

  /* ----- call signalling over REST (v2.6) -----
   * Text/photo REST worked on King's phone while WS signalling vanished
   * into a half-dead socket, so the app dual-sends offer/answer/ICE via
   * WS + POST /api/signal (server dedupes by signal id) and polls
   * GET /api/signals during a call as a receive fallback. */
  if (route === 'POST /api/signal') {
    const body = await readBody(req);
    const toEmail = normEmail(body.toEmail);
    if (!toEmail || body.data === undefined) {
      return fail(res, 400, 'toEmail and data are required');
    }
    if (toEmail === me.email) return fail(res, 400, 'Invalid recipient');
    if (!findUser(toEmail)) return fail(res, 404, 'User not found');
    if (isBlocked(me.email, toEmail)) return fail(res, 403, 'Blocked');
    const r = deliverSignal(me.email, toEmail, body.data);
    return sendJson(res, 200, {
      ok: true, delivered: r.delivered, queued: r.queued,
      duplicate: r.duplicate, id: r.id,
    });
  }

  if (route === 'GET /api/signals') {
    const list = pruneSignals(me.email);
    return sendJson(res, 200, { signals: list.map((e) => e.event) });
  }

  if (route === 'POST /api/signals/ack') {
    const body = await readBody(req);
    const removed = ackSignals(me.email, body.ids);
    return sendJson(res, 200, { ok: true, removed });
  }

  /* ----- notification catch-up (v2.7) -----
   * The Android foreground service keeps a WS open for instant message /
   * call notifications while the UI is closed, and polls this endpoint
   * as a catch-up so nothing is missed across socket drops or server
   * restarts. Lightweight: no media payloads, text preview capped.
   * `since` is a ms epoch; response carries serverTime so the client
   * can advance its cursor without clock-skew duplicates (clients also
   * dedupe by message id). Pending call offers/ends are included so a
   * ringing call is noticed even if the WS push was lost; the full
   * offer SDP stays in the /api/signals queue for the app UI. */
  if (route === 'GET /api/events') {
    if (rateLimited(`events:${me.email}`, 240, 60 * 1000)) {
      return fail(res, 429, 'Too many requests, slow down');
    }
    const sinceRaw = Number(url.searchParams.get('since') || 0);
    const since = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
    const blocked = new Set(store.data.blocks
      .filter((b) => b.blockerEmail === me.email)
      .map((b) => b.blockedEmail));
    const myGroups = new Map();
    for (const g of store.data.groups) {
      if (g.members.includes(me.email)) myGroups.set(g.id, g);
    }
    const messages = store.data.messages
      .filter((m) => {
        if (m.deleted || m.fromEmail === me.email || !(m.ts > since)) return false;
        if (m.groupId) {
          const g = myGroups.get(m.groupId);
          if (!g) return false;
          const joined = (g.memberSince && g.memberSince[me.email]) || 0;
          return m.ts >= joined;
        }
        return m.toEmail === me.email && !blocked.has(m.fromEmail);
      })
      .sort((a, b) => a.ts - b.ts)
      .slice(-50)
      .map((m) => {
        const sender = findUser(m.fromEmail);
        const g = m.groupId ? myGroups.get(m.groupId) : null;
        return {
          id: m.id,
          fromEmail: m.fromEmail,
          fromName: sender ? (sender.displayName || emailPrefix(m.fromEmail)) : emailPrefix(m.fromEmail),
          toEmail: m.toEmail || null,
          groupId: m.groupId || null,
          groupName: g ? g.name : null,
          kind: m.kind || 'text',
          text: typeof m.text === 'string' ? m.text.slice(0, 500) : '',
          callType: m.callType || null,
          callStatus: m.callStatus || null,
          durationSec: m.durationSec || null,
          ts: m.ts,
        };
      });
    const calls = pruneSignals(me.email)
      .filter((e) => e.event && e.event.data
        && (e.event.data.kind === 'call-offer' || e.event.data.kind === 'call-end')
        && !e.event.data.restart)
      .map((e) => ({
        id: e.event.data.id || null,
        kind: e.event.data.kind,
        fromEmail: e.event.fromEmail,
        fromName: e.event.data.fromName || emailPrefix(e.event.fromEmail),
        video: Boolean(e.event.data.video),
      }));
    return sendJson(res, 200, { serverTime: Date.now(), messages, calls });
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
    const now = Date.now();
    const group = {
      id: crypto.randomUUID(), name, adminEmail: me.email,
      members: all, createdAt: now,
      memberSince: Object.fromEntries(all.map((e) => [e, now])),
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
    const group = findGroup(safeDecode(groupMembersMatch[1]));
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
    group.memberSince = group.memberSince || {};
    group.memberSince[email] = Date.now(); // no access to earlier history
    await store.save();
    pushToMany(group.members, { type: 'group-updated', group: publicGroup(group) }, me.email);
    return sendJson(res, 200, { group: publicGroup(group) });
  }

  const groupLeaveMatch = /^\/api\/groups\/([^/]+)\/leave$/.exec(url.pathname);
  if (req.method === 'POST' && groupLeaveMatch) {
    const group = findGroup(safeDecode(groupLeaveMatch[1]));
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
    if (rateLimited(`send:${me.email}`, 120, 60 * 1000)) {
      return fail(res, 429, 'Too many messages, slow down');
    }
    const body = await readBody(req);
    const toEmail = normEmail(body.toEmail);
    const groupId = cleanStr(body.groupId) || null;
    if (Boolean(toEmail) === Boolean(groupId)) {
      return fail(res, 400, 'Exactly one of toEmail or groupId is required');
    }
    const kind = body.kind === undefined ? 'text' : body.kind;
    if (!['text', 'image', 'voice', 'video', 'call'].includes(kind)) return fail(res, 400, 'kind must be text, image, voice, video or call');
    let text = typeof body.text === 'string' ? body.text : '';
    if (text.length > TEXT_LIMIT) return fail(res, 400, `Text too long (max ${TEXT_LIMIT} characters)`);
    if (kind === 'text' && !text.trim()) return fail(res, 400, 'text is required');

    let mediaBase64 = null;
    let mediaMime = null;
    let durationSec = null;
    // v2.25 call-end card (WhatsApp-style bubble in the 1:1 chat).
    // Either side may report the finished call; callId dedupes so the
    // chat gets exactly one card. callerEmail keeps the direction
    // right no matter which side reported it first.
    let callId = null;
    let callerEmail = null;
    let callType = null;
    let callStatus = null;
    if (kind === 'call') {
      if (groupId) return fail(res, 400, 'call records are only for 1:1 chats');
      callId = cleanStr(body.callId) || '';
      if (!/^[A-Za-z0-9-]{8,80}$/.test(callId)) return fail(res, 400, 'Invalid callId');
      callerEmail = normEmail(body.callerEmail);
      if (callerEmail !== me.email && callerEmail !== toEmail) {
        return fail(res, 400, 'callerEmail must be one of the two users');
      }
      callType = body.callType === 'video' ? 'video' : body.callType === 'voice' ? 'voice' : null;
      if (!callType) return fail(res, 400, 'callType must be voice or video');
      const statuses = ['ended', 'no-answer', 'declined', 'cancelled', 'busy', 'missed', 'failed'];
      callStatus = statuses.includes(body.callStatus) ? body.callStatus : null;
      if (!callStatus) return fail(res, 400, 'Invalid callStatus');
      const d = Number(body.durationSec || 0);
      if (!Number.isFinite(d) || d < 0 || d > 86400) return fail(res, 400, 'Invalid durationSec');
      durationSec = Math.floor(d);
      if (callStatus !== 'ended') durationSec = 0;
      // Fallback text so older app versions still show something sane.
      text = callType === 'video' ? '🎥 تماس تصویری' : '📞 تماس صوتی';
    }
    if (kind === 'image' || kind === 'voice' || kind === 'video') {
      const media = parseMedia(kind, body);
      if (media.error) return fail(res, media.status, media.error);
      mediaBase64 = media.mediaBase64;
      mediaMime = media.mediaMime;
      if ((kind === 'voice' || kind === 'video') && body.durationSec !== undefined && body.durationSec !== null) {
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
      if (toEmail === me.email) return fail(res, 400, 'You cannot message yourself');
      if (!findUser(toEmail)) return fail(res, 404, 'User not found');
      if (isBlocked(me.email, toEmail)) return fail(res, 403, 'Messaging is blocked between these users');
    }

    if (kind === 'call') {
      const existing = store.data.messages.find((m) => m.kind === 'call'
        && m.callId === callId && !m.deleted
        && ((m.fromEmail === me.email && m.toEmail === toEmail)
          || (m.fromEmail === toEmail && m.toEmail === me.email)));
      if (existing) return sendJson(res, 200, { message: existing, duplicate: true });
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
      callId,
      callerEmail,
      callType,
      callStatus,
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
      const since = (group.memberSince && group.memberSince[me.email]) || 0;
      messages = store.data.messages.filter((m) => !m.deleted && m.groupId === groupId && m.ts >= since);
    } else {
      messages = store.data.messages.filter(
        (m) =>
          !m.deleted &&
          ((m.fromEmail === me.email && m.toEmail === withEmail) ||
          (m.fromEmail === withEmail && m.toEmail === me.email))
      );
    }
    messages = messages.sort((a, b) => a.ts - b.ts).slice(-MESSAGES_MAX);
    return sendJson(res, 200, { messages, messageTtlHours: MESSAGE_TTL_HOURS });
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
      if (inScope && !m.deleted && m.fromEmail !== me.email && !m.readBy.includes(me.email)) {
        m.readBy.push(me.email);
        updated++;
      }
    }
    if (updated > 0) schedulePersist(); // receipt pushed now; save coalesced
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
    const message = store.data.messages.find((m) => m.id === safeDecode(deleteMessageMatch[1]));
    if (!message) return fail(res, 404, 'Message not found');
    if (message.fromEmail !== me.email) return fail(res, 403, 'Only the sender can delete this message');
    // v2.28: tombstone kept only for call-card dedupe/idempotent re-delete
    // until the 48h TTL prune; history/events never serve deleted messages,
    // so it disappears for sender, receiver and group at once.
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
    broadcastPresence({ email: myEmail, online: false, lastSeen: Date.now() });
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
    if (!user || !isVerified(user)) {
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
    user.lastSeen = Date.now(); // volatile: no snapshot save for presence
    if (!wasOnline) broadcastPresence(user); // to all, incl. the new socket
    // Snapshot: tell the new socket which of ITS contacts are online.
    for (const email of relatedEmails(user.email)) {
      if (!socketsByEmail.has(email)) continue;
      const other = findUser(email);
      if (other) {
        conn.send({
          type: 'presence', email: other.email, online: true,
          lastSeen: typeof other.lastSeen === 'number' ? other.lastSeen : null,
        });
      }
    }

    flushSignals(user.email, conn); // deliver queued call offers/ICE

    conn.onClose = () => {
      const set = socketsByEmail.get(user.email);
      if (set) { set.delete(conn); if (set.size === 0) socketsByEmail.delete(user.email); }
      if (!socketsByEmail.has(user.email)) {
        const fresh = findUser(user.email); // may be gone (account deleted)
        if (fresh) {
          fresh.online = false;
          fresh.lastSeen = Date.now(); // volatile: no snapshot save for presence
          broadcastPresence(fresh);
        }
      }
    };
    const wsHits = [];
    conn.onMessage = (raw) => {
      const nowMs = Date.now();
      while (wsHits.length && nowMs - wsHits[0] > 60 * 1000) wsHits.shift();
      wsHits.push(nowMs);
      if (wsHits.length > 240) return conn.send({ type: 'error', error: 'Rate limited' });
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
        if (toEmail && toEmail === user.email) return conn.send({ type: 'error', error: 'Invalid recipient' });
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
      if (msg.type === 'signal-received') {
        // Recipient confirms receipt: drop the store-and-forward copy.
        ackSignals(user.email, Array.isArray(msg.ids) ? msg.ids : [msg.id]);
        return;
      }
      if (msg.type === 'signal') {
        const toEmail = normEmail(msg.toEmail);
        if (!toEmail || msg.data === undefined) return conn.send({ type: 'error', error: 'toEmail and data are required' });
        if (toEmail === user.email) return conn.send({ type: 'error', error: 'Invalid recipient' });
        if (!findUser(toEmail)) return conn.send({ type: 'error', error: 'User not found' });
        if (isBlocked(user.email, toEmail)) return conn.send({ type: 'error', error: 'Blocked' });
        const r = deliverSignal(user.email, toEmail, msg.data);
        const kind = msg.data && typeof msg.data === 'object' ? msg.data.kind : '';
        if (kind === 'call-offer' || kind === 'call-answer') {
          // Ack immediately on receipt (not after delivery): delivered =
          // pushed to a live socket now, queued = stored for the
          // recipient's reconnect/poll. Both can be true.
          conn.send({
            type: 'signal-ack', kind, toEmail, id: r.id,
            delivered: r.delivered, queued: r.queued, duplicate: r.duplicate,
          });
        }
        return;
      }
      conn.send({ type: 'error', error: 'Unknown message type' });
    };
  }).catch((err) => {
    console.error('[server] ws upgrade before store ready', err);
    socket.destroy();
  });
});

// Keep idle sockets alive through free-host proxies; reap half-dead ones
// (no frame/pong for 75s) so presence and pushTo() stop reporting a
// vanished phone as online/delivered.
const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const set of socketsByEmail.values()) {
    for (const conn of [...set]) {
      if (now - (conn.lastRx || 0) > 75000) conn.close(1001);
      else conn.ping();
    }
  }
}, 15000);
heartbeat.unref();
/* v2.27: sweep expired messages even with no traffic (free host may
 * sleep; the boot + lazy sweeps cover wake-up). */
const ttlSweep = setInterval(() => {
  if (storeLoaded) pruneExpiredMessages();
}, 15 * 60 * 1000);
ttlSweep.unref();

/* ---------------- boot + graceful shutdown ---------------- */

if (require.main === module) {
  storeReady
    .then((mode) => {
      pruneExpiredMessages(); // v2.27: drop >48h history before serving
      server.listen(PORT, HOST, () => {
        console.log(
          `S messenger server listening on http://${HOST}:${PORT} ` +
          `(data: ${DATA_FILE}, persistence: ${mode})`
        );
      });
    })
    .catch((err) => {
      // Unexpected init failure only: Upstash failure resolves as
      // 'remote-degraded' inside store.init() and the server still starts.
      console.error('[server] store init failed, exiting:', err);
      process.exit(1);
    });
  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] ${signal} received, shutting down…`);
    clearInterval(heartbeat);
    clearInterval(ttlSweep);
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
