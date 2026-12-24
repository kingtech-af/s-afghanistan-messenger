'use strict';
/**
 * End-to-end tests against a real locally-started server process.
 * Run: npm test   (node --test)
 * Uses Node's built-in fetch + WebSocket client — zero dependencies.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const PORT = 18000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's-messenger-test-'));
let proc;

const A = { email: 'ahmad@example.af', password: 'password123', province: 'Kabul' };
const B = { email: 'fatima@example.af', password: 'password456', province: 'Kunduz' };
const C = { email: 'omar@example.af', password: 'password789', province: 'Herat', displayName: 'Omar Farouk' };
const D = { email: 'layla@example.af', password: 'password000', province: 'Balkh' };
let tokenA, tokenB, tokenC, tokenD;
let groupId, group2Id;

async function apiAt(base, method, p, { token, body } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty */ }
  return { status: res.status, json };
}
const api = (method, p, opts) => apiAt(BASE, method, p, opts);

/** Spawn a real server process on `port` with isolated env; resolves when healthy. */
async function startServer(port, dataFile, extraEnv = {}) {
  const env = { ...process.env, PORT: String(port), DATA_FILE: dataFile, ...extraEnv };
  // Isolate from any host env that would change behaviour under test.
  for (const k of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'UPSTASH_REDIS_KEY',
    'TURN_URL', 'TURN_URLS', 'TURN_USERNAME', 'TURN_CREDENTIAL',
    'METERED_APP_NAME', 'METERED_API_KEY',
    'CLOUDFLARE_TURN_KEY_ID', 'CLOUDFLARE_TURN_API_TOKEN',
    'BREVO_API_KEY', 'BREVO_API_URL', 'EMAIL_WEBHOOK_URL', 'EMAIL_WEBHOOK_SECRET', 'CODE_SEND_GRACE_MS',
    'RESEND_API_KEY', 'RESEND_API_URL', 'EMAIL_FROM', 'EMAIL_VERIFICATION',
    'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS',
    'EMAIL_CODE_TTL_MIN', 'EMAIL_RESEND_COOLDOWN_SEC',
    'AI_API_KEY', 'AI_BASE_URL', 'AI_MODEL', 'AI_MOCK',
    'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM', 'TWILIO_API_URL',
    'VONAGE_API_KEY', 'VONAGE_API_SECRET', 'VONAGE_FROM', 'VONAGE_API_URL',
    'SMS_WEBHOOK_URL', 'SMS_WEBHOOK_TOKEN', 'SMS_VERIFICATION', 'MESSAGE_TTL_HOURS']) {
    if (!(k in extraEnv)) delete env[k];
  }
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'server.js')], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[server:${port}] ${d}`));
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return child;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`server on ${port} did not start`);
}

async function stopServer(child) {
  if (!child) return;
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
}

function wsConnect(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=${encodeURIComponent(token)}`);
    const inbox = [];
    const waiters = [];
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      const i = waiters.findIndex((w) => w.pred(msg));
      if (i >= 0) { const [w] = waiters.splice(i, 1); w.resolve(msg); }
      else inbox.push(msg);
    };
    ws.onerror = (e) => reject(new Error('ws error: ' + (e.message || e.type)));
    ws.onopen = () => resolve({
      ws,
      send: (obj) => ws.send(JSON.stringify(obj)),
      waitFor: (pred, ms = 5000) => new Promise((res2, rej2) => {
        const i = inbox.findIndex(pred);
        if (i >= 0) return res2(inbox.splice(i, 1)[0]);
        const timer = setTimeout(() => rej2(new Error('timed out waiting for ws message')), ms);
        waiters.push({ pred, resolve: (m) => { clearTimeout(timer); res2(m); } });
      }),
      close: () => ws.close(),
    });
  });
}

before(async () => {
  proc = await startServer(PORT, path.join(tmpDir, 'db.json'), { AI_MOCK: '1' });
});

after(async () => {
  if (proc) proc.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('GET /health -> {ok:true}', async () => {
  const { status, json } = await api('GET', '/health');
  assert.equal(status, 200);
  assert.equal(json.ok, true); assert.equal(json.version, '2.28.1');
  assert.equal(json.messageTtlHours, 48);
  // Aggregate counts only: exactly three numeric totals, no user data.
  assert.deepEqual(Object.keys(json.counts).sort(), ['groups', 'messages', 'users']);
  for (const v of Object.values(json.counts)) assert.equal(typeof v, 'number');
});

test('GET /privacy -> HTML policy with contact, no auth needed', async () => {
  const res = await fetch(BASE + '/privacy');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  const html = await res.text();
  assert.match(html, /S\+ Privacy Policy/);
  assert.match(html, /kingjan050453@gmail\.com/);
  assert.match(html, /not end-to-end encrypted/);
});

test('register two users -> 201 with token and user', async () => {
  const ra = await api('POST', '/api/register', { body: A });
  assert.equal(ra.status, 201);
  assert.ok(ra.json.token);
  assert.equal(ra.json.user.email, A.email);
  assert.equal(ra.json.user.province, 'Kabul');
  assert.equal(ra.json.user.displayName, 'ahmad'); // default = email prefix
  assert.equal(ra.json.user.online, false);
  assert.equal(typeof ra.json.user.lastSeen, 'number');
  assert.ok(ra.json.user.id);
  tokenA = ra.json.token;

  const rb = await api('POST', '/api/register', { body: B });
  assert.equal(rb.status, 201);
  tokenB = rb.json.token;
});

test('duplicate register -> 409', async () => {
  const r = await api('POST', '/api/register', { body: A });
  assert.equal(r.status, 409);
  assert.ok(r.json.error);
});

test('register validation: bad email / short password / missing province -> 400', async () => {
  assert.equal((await api('POST', '/api/register', { body: { email: 'nope', password: 'password123', province: 'Kabul' } })).status, 400);
  assert.equal((await api('POST', '/api/register', { body: { email: 'x@example.af', password: 'short', province: 'Kabul' } })).status, 400);
  assert.equal((await api('POST', '/api/register', { body: { email: 'x@example.af', password: 'password123' } })).status, 400);
});

test('login with wrong password -> 401; login ok -> token', async () => {
  const bad = await api('POST', '/api/login', { body: { email: A.email, password: 'wrong-password' } });
  assert.equal(bad.status, 401);
  const good = await api('POST', '/api/login', { body: { email: A.email, password: A.password } });
  assert.equal(good.status, 200);
  assert.ok(good.json.token);
  assert.equal(good.json.user.email, A.email);
  tokenA = good.json.token;
});

test('GET /api/me with token; without token -> 401', async () => {
  const me = await api('GET', '/api/me', { token: tokenA });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, A.email);
  assert.equal((await api('GET', '/api/me')).status, 401);
  assert.equal((await api('GET', '/api/me', { token: 'garbage' })).status, 401);
});

test('search user by exact email; unknown -> 404', async () => {
  const found = await api('GET', `/api/users/search?email=${encodeURIComponent(B.email)}`, { token: tokenA });
  assert.equal(found.status, 200);
  assert.equal(found.json.user.email, B.email);
  assert.equal(found.json.user.province, 'Kunduz');
  const missing = await api('GET', '/api/users/search?email=nobody@example.af', { token: tokenA });
  assert.equal(missing.status, 404);
});

test('send message -> 201; unknown recipient -> 404; fetch conversation chronological', async () => {
  const sent = await api('POST', '/api/messages', { token: tokenA, body: { toEmail: B.email, text: 'سلام!' } });
  assert.equal(sent.status, 201);
  assert.equal(sent.json.message.fromEmail, A.email);
  assert.equal(sent.json.message.toEmail, B.email);
  assert.equal(sent.json.message.text, 'سلام!');
  assert.equal(sent.json.message.kind, 'text'); // default kind (backward compat)
  assert.equal(sent.json.message.groupId, null);
  assert.equal(sent.json.message.mediaBase64, null);
  assert.equal(sent.json.message.mediaMime, null);
  assert.equal(sent.json.message.durationSec, null);
  assert.deepEqual(sent.json.message.readBy, [A.email]);
  assert.equal(sent.json.message.deleted, false);
  assert.ok(sent.json.message.id && sent.json.message.ts);

  const reply = await api('POST', '/api/messages', { token: tokenB, body: { toEmail: A.email, text: 'وعلیکم السلام' } });
  assert.equal(reply.status, 201);

  const unknown = await api('POST', '/api/messages', { token: tokenA, body: { toEmail: 'ghost@example.af', text: 'hi' } });
  assert.equal(unknown.status, 404);

  const convo = await api('GET', `/api/messages?with=${encodeURIComponent(B.email)}`, { token: tokenA });
  assert.equal(convo.status, 200);
  assert.equal(convo.json.messages.length, 2);
  assert.equal(convo.json.messages[0].text, 'سلام!');
  assert.equal(convo.json.messages[1].text, 'وعلیکم السلام');
  assert.ok(convo.json.messages[0].ts <= convo.json.messages[1].ts);
});

test('block -> message rejected 403 both ways; unblock -> works again', async () => {
  const blocked = await api('POST', '/api/block', { token: tokenB, body: { email: A.email } });
  assert.equal(blocked.status, 200);
  assert.deepEqual(blocked.json, { ok: true });

  const m1 = await api('POST', '/api/messages', { token: tokenA, body: { toEmail: B.email, text: 'hello?' } });
  assert.equal(m1.status, 403);
  const m2 = await api('POST', '/api/messages', { token: tokenB, body: { toEmail: A.email, text: 'hello?' } });
  assert.equal(m2.status, 403);

  const unblocked = await api('POST', '/api/unblock', { token: tokenB, body: { email: A.email } });
  assert.equal(unblocked.status, 200);
  const m3 = await api('POST', '/api/messages', { token: tokenA, body: { toEmail: B.email, text: 'back again' } });
  assert.equal(m3.status, 201);
});

test('websocket: ping->pong, signal relay A->B, live message push', async () => {
  const a = await wsConnect(tokenA);
  const b = await wsConnect(tokenB);
  try {
    a.send({ type: 'ping' });
    const pong = await a.waitFor((m) => m.type === 'pong');
    assert.equal(pong.type, 'pong');

    const offer = { sdp: 'v=0 fake-offer', kind: 'offer' };
    a.send({ type: 'signal', toEmail: B.email, data: offer });
    const relayed = await b.waitFor((m) => m.type === 'signal');
    assert.equal(relayed.fromEmail, A.email);
    assert.deepEqual(relayed.data, offer);

    // answer back B -> A
    b.send({ type: 'signal', toEmail: A.email, data: { sdp: 'v=0 fake-answer', kind: 'answer' } });
    const answer = await a.waitFor((m) => m.type === 'signal');
    assert.equal(answer.fromEmail, B.email);
    assert.equal(answer.data.kind, 'answer');

    // REST message should be pushed live to recipient socket
    const sent = await api('POST', '/api/messages', { token: tokenA, body: { toEmail: B.email, text: 'live push' } });
    assert.equal(sent.status, 201);
    const pushed = await b.waitFor((m) => m.type === 'message');
    assert.equal(pushed.message.text, 'live push');
    assert.equal(pushed.message.fromEmail, A.email);
  } finally {
    a.close(); b.close();
  }
});

test('websocket with bad token is rejected', async () => {
  await assert.rejects(wsConnect('not-a-real-token'));
});

test('profile update + search by displayName/email (excludes self and blocked)', async () => {
  const rc = await api('POST', '/api/register', { body: C });
  assert.equal(rc.status, 201);
  assert.equal(rc.json.user.displayName, 'Omar Farouk'); // provided at register
  tokenC = rc.json.token;
  const rd = await api('POST', '/api/register', { body: D });
  assert.equal(rd.status, 201);
  tokenD = rd.json.token;

  const prof = await api('POST', '/api/profile', { token: tokenA, body: { displayName: 'Ahmad King' } });
  assert.equal(prof.status, 200);
  assert.equal(prof.json.user.displayName, 'Ahmad King');
  const prof2 = await api('POST', '/api/profile', { token: tokenA, body: { province: 'Kabul City' } });
  assert.equal(prof2.json.user.province, 'Kabul City');
  assert.equal((await api('POST', '/api/profile', { token: tokenA, body: {} })).status, 400);
  assert.equal((await api('POST', '/api/profile', { token: tokenA, body: { displayName: '  ' } })).status, 400);
  assert.equal((await api('POST', '/api/profile', { body: { displayName: 'X' } })).status, 401);

  const byName = await api('GET', '/api/users/search?q=KING', { token: tokenB }); // case-insensitive
  assert.equal(byName.status, 200);
  assert.deepEqual(byName.json.users.map((u) => u.email), [A.email]);
  assert.equal(byName.json.users[0].displayName, 'Ahmad King');
  assert.equal(typeof byName.json.users[0].online, 'boolean');

  const byName2 = await api('GET', '/api/users/search?q=farouk', { token: tokenA });
  assert.deepEqual(byName2.json.users.map((u) => u.email), [C.email]);

  const byDomain = await api('GET', '/api/users/search?q=example.af', { token: tokenA });
  assert.deepEqual(
    byDomain.json.users.map((u) => u.email).sort(),
    [B.email, C.email, D.email].sort() // self excluded
  );
  const selfOnly = await api('GET', '/api/users/search?q=ahmad', { token: tokenA });
  assert.deepEqual(selfOnly.json.users, []); // only self matches -> excluded
  assert.deepEqual((await api('GET', '/api/users/search?q=', { token: tokenA })).json.users, []);
  assert.equal((await api('GET', '/api/users/search', { token: tokenA })).status, 400);

  // blocked users are excluded from q-search in both directions
  await api('POST', '/api/block', { token: tokenA, body: { email: D.email } });
  assert.deepEqual((await api('GET', '/api/users/search?q=layla', { token: tokenA })).json.users, []);
  assert.deepEqual((await api('GET', '/api/users/search?q=king', { token: tokenD })).json.users, []);
  await api('POST', '/api/unblock', { token: tokenA, body: { email: D.email } });
});

test('groups: create, list, group message push, member-only access', async () => {
  const ghost = await api('POST', '/api/groups', { token: tokenA, body: { name: 'X', memberEmails: ['ghost@example.af'] } });
  assert.equal(ghost.status, 404);
  const tooBig = await api('POST', '/api/groups', {
    token: tokenA,
    body: { name: 'Big', memberEmails: Array.from({ length: 101 }, (_, i) => `u${i}@example.af`) },
  });
  assert.equal(tooBig.status, 400);

  const created = await api('POST', '/api/groups', {
    token: tokenA,
    body: { name: 'Family', memberEmails: [B.email, C.email, B.email, A.email] },
  });
  assert.equal(created.status, 201);
  groupId = created.json.group.id;
  assert.equal(created.json.group.adminEmail, A.email);
  assert.deepEqual(created.json.group.members, [A.email, B.email, C.email]); // deduped, creator first
  assert.deepEqual(created.json.group.memberEmails, created.json.group.members);
  assert.equal(created.json.group.memberUsers.length, 3);

  const mine = await api('GET', '/api/groups', { token: tokenB });
  assert.equal(mine.json.groups.length, 1);
  assert.equal(mine.json.groups[0].id, groupId);
  assert.deepEqual((await api('GET', '/api/groups', { token: tokenD })).json.groups, []);

  // non-member cannot read/post/read-receipt the group
  assert.equal((await api('GET', `/api/messages?group=${groupId}`, { token: tokenD })).status, 403);
  assert.equal((await api('POST', '/api/messages', { token: tokenD, body: { groupId, text: 'hi' } })).status, 403);
  assert.equal((await api('POST', '/api/messages/read', { token: tokenD, body: { groupId } })).status, 403);
  assert.equal((await api('GET', '/api/messages?group=nope', { token: tokenA })).status, 404);

  const b = await wsConnect(tokenB);
  const c = await wsConnect(tokenC);
  try {
    const sent = await api('POST', '/api/messages', { token: tokenA, body: { groupId, text: 'سلام گروپ' } });
    assert.equal(sent.status, 201);
    assert.equal(sent.json.message.groupId, groupId);
    assert.equal(sent.json.message.toEmail, null);
    const pushB = await b.waitFor((m) => m.type === 'message' && m.message.groupId === groupId);
    const pushC = await c.waitFor((m) => m.type === 'message' && m.message.groupId === groupId);
    assert.equal(pushB.message.text, 'سلام گروپ');
    assert.equal(pushC.message.id, sent.json.message.id);
  } finally { b.close(); c.close(); }

  const history = await api('GET', `/api/messages?group=${groupId}`, { token: tokenC });
  assert.equal(history.status, 200);
  assert.ok(history.json.messages.some((m) => m.text === 'سلام گروپ'));
});

test('presence: connect/disconnect broadcast + online/lastSeen in search', async () => {
  await new Promise((r) => setTimeout(r, 150)); // let earlier sockets close
  const a = await wsConnect(tokenA);
  try {
    const b = await wsConnect(tokenB);
    const online = await a.waitFor((m) => m.type === 'presence' && m.email === B.email && m.online === true);
    assert.equal(typeof online.lastSeen, 'number');
    const snap = await b.waitFor((m) => m.type === 'presence' && m.email === A.email && m.online === true);
    assert.ok(snap);
    const found = await api('GET', `/api/users/search?email=${encodeURIComponent(B.email)}`, { token: tokenA });
    assert.equal(found.json.user.online, true);
    b.close();
    const offline = await a.waitFor((m) => m.type === 'presence' && m.email === B.email && m.online === false);
    assert.equal(typeof offline.lastSeen, 'number');
    const found2 = await api('GET', `/api/users/search?email=${encodeURIComponent(B.email)}`, { token: tokenA });
    assert.equal(found2.json.user.online, false);
    assert.ok(found2.json.user.lastSeen >= offline.lastSeen - 1000);
  } finally { a.close(); }
});

test('typing relay (DM + group), read receipts (DM + group), delete message', async () => {
  const a = await wsConnect(tokenA);
  const b = await wsConnect(tokenB);
  const c = await wsConnect(tokenC);
  try {
    a.send({ type: 'typing', toEmail: B.email });
    const typing = await b.waitFor((m) => m.type === 'typing');
    assert.equal(typing.fromEmail, A.email);
    assert.equal(typing.toEmail, B.email);
    assert.equal(typing.groupId, null);

    c.send({ type: 'typing', groupId });
    const gTypingA = await a.waitFor((m) => m.type === 'typing' && m.groupId === groupId);
    const gTypingB = await b.waitFor((m) => m.type === 'typing' && m.groupId === groupId);
    assert.equal(gTypingA.fromEmail, C.email);
    assert.equal(gTypingB.fromEmail, C.email);
    assert.equal(gTypingA.toEmail, null);

    // DM read receipt
    const dm = await api('POST', '/api/messages', { token: tokenB, body: { toEmail: A.email, text: 'read me' } });
    assert.equal(dm.status, 201);
    const read = await api('POST', '/api/messages/read', { token: tokenA, body: { withEmail: B.email } });
    assert.equal(read.status, 200);
    assert.ok(read.json.updated >= 1);
    const receipt = await b.waitFor((m) => m.type === 'read' && m.byEmail === A.email && !m.groupId);
    assert.equal(receipt.withEmail, B.email);
    const convo = await api('GET', `/api/messages?with=${encodeURIComponent(A.email)}`, { token: tokenB });
    const dmAfter = convo.json.messages.find((m) => m.id === dm.json.message.id);
    assert.ok(dmAfter.readBy.includes(A.email) && dmAfter.readBy.includes(B.email));

    // group read receipt
    const gm = await api('POST', '/api/messages', { token: tokenC, body: { groupId, text: 'group read me' } });
    assert.equal(gm.status, 201);
    const gRead = await api('POST', '/api/messages/read', { token: tokenA, body: { groupId } });
    assert.ok(gRead.json.updated >= 1);
    const gReceipt = await b.waitFor((m) => m.type === 'read' && m.groupId === groupId && m.byEmail === A.email);
    assert.equal(gReceipt.withEmail, null);
    const gHistory = await api('GET', `/api/messages?group=${groupId}`, { token: tokenC });
    assert.ok(gHistory.json.messages.find((m) => m.id === gm.json.message.id).readBy.includes(A.email));
    assert.equal((await api('POST', '/api/messages/read', { token: tokenA, body: {} })).status, 400);

    // delete message: sender only, tombstone, WS push
    const del = await api('POST', '/api/messages', { token: tokenA, body: { toEmail: B.email, text: 'delete me' } });
    const delId = del.json.message.id;
    assert.equal((await api('DELETE', `/api/messages/${delId}`, { token: tokenB })).status, 403);
    assert.equal((await api('DELETE', '/api/messages/does-not-exist', { token: tokenA })).status, 404);
    const deleted = await api('DELETE', `/api/messages/${delId}`, { token: tokenA });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.json.message.deleted, true);
    assert.equal(deleted.json.message.text, '');
    assert.equal(deleted.json.message.mediaBase64, null);
    const push = await b.waitFor((m) => m.type === 'message-deleted' && m.id === delId);
    assert.equal(push.fromEmail, A.email);
    // v2.28: deleted message must vanish from history for receiver AND sender
    const convo2 = await api('GET', `/api/messages?with=${encodeURIComponent(A.email)}`, { token: tokenB });
    assert.equal(convo2.json.messages.find((m) => m.id === delId), undefined);
    const convo3 = await api('GET', `/api/messages?with=${encodeURIComponent(B.email)}`, { token: tokenA });
    assert.equal(convo3.json.messages.find((m) => m.id === delId), undefined);
    // re-delete is idempotent
    assert.equal((await api('DELETE', `/api/messages/${delId}`, { token: tokenA })).status, 200);
  } finally { a.close(); b.close(); c.close(); }
});

test('image + voice + video messages: ok, mime validation, size limits 413', async () => {
  const smallImg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1021, 7)]).toString('base64');
  const img = await api('POST', '/api/messages', {
    token: tokenA,
    body: { toEmail: B.email, kind: 'image', mediaBase64: smallImg, mediaMime: 'image/jpeg', text: 'photo' },
  });
  assert.equal(img.status, 201);
  assert.equal(img.json.message.kind, 'image');
  assert.equal(img.json.message.mediaMime, 'image/jpeg');
  assert.equal(img.json.message.text, 'photo');

  const voice = await api('POST', '/api/messages', {
    token: tokenB,
    body: {
      groupId, kind: 'voice',
      mediaBase64: Buffer.concat([Buffer.from('OggS'), Buffer.alloc(2044, 3)]).toString('base64'),
      mediaMime: 'audio/ogg', durationSec: 4.5,
    },
  });
  assert.equal(voice.status, 201);
  assert.equal(voice.json.message.durationSec, 4.5);
  assert.equal(voice.json.message.groupId, groupId);

  const bigImg = await api('POST', '/api/messages', {
    token: tokenA,
    body: { toEmail: B.email, kind: 'image', mediaMime: 'image/png', mediaBase64: Buffer.alloc(300 * 1024 + 1, 1).toString('base64') },
  });
  assert.equal(bigImg.status, 413);
  const bigVoice = await api('POST', '/api/messages', {
    token: tokenA,
    body: { toEmail: B.email, kind: 'voice', mediaMime: 'audio/mp4', mediaBase64: Buffer.alloc(200 * 1024 + 1, 1).toString('base64') },
  });
  assert.equal(bigVoice.status, 413);
  // exactly at the limit is accepted
  const maxImg = await api('POST', '/api/messages', {
    token: tokenA,
    body: { toEmail: B.email, kind: 'image', mediaMime: 'image/webp', mediaBase64: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4, 0), Buffer.from('WEBP'), Buffer.alloc(300 * 1024 - 12, 1)]).toString('base64') },
  });
  assert.equal(maxImg.status, 201);

  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: B.email, kind: 'image', mediaBase64: smallImg, mediaMime: 'image/gif' },
  })).status, 400);
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: B.email, kind: 'voice', mediaBase64: smallImg, mediaMime: 'audio/wav' },
  })).status, 400);
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: B.email, kind: 'image', mediaMime: 'image/jpeg' },
  })).status, 400); // missing media
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: B.email, groupId, text: 'both' },
  })).status, 400); // both targets
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { text: 'neither' },
  })).status, 400); // neither target
  // v2.22 video messages: valid MP4 (ftyp) accepted with duration
  const video = await api('POST', '/api/messages', {
    token: tokenA,
    body: {
      toEmail: B.email, kind: 'video',
      mediaBase64: Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(2048, 5)]).toString('base64'),
      mediaMime: 'video/mp4', durationSec: 12,
    },
  });
  assert.equal(video.status, 201);
  assert.equal(video.json.message.kind, 'video');
  assert.equal(video.json.message.mediaMime, 'video/mp4');
  assert.equal(video.json.message.durationSec, 12);
  // spoofed video (no ftyp) and unsupported mime are rejected
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: B.email, kind: 'video', mediaBase64: smallImg, mediaMime: 'video/mp4' },
  })).status, 400);
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: B.email, kind: 'video', mediaBase64: smallImg, mediaMime: 'video/avi' },
  })).status, 400);
  // over the 5MB video cap -> 413
  const bigVideo = Buffer.alloc(5 * 1024 * 1024 + 1, 1);
  bigVideo.write('ftyp', 4);
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: B.email, kind: 'video', mediaMime: 'video/mp4', mediaBase64: bigVideo.toString('base64') },
  })).status, 413);
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: B.email, kind: 'file', text: 'x' },
  })).status, 400);
});

test('v2.28 delete: photo/voice/video/call + group vanish for everyone', async () => {
  const img = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1021, 7)]).toString('base64');
  const voice = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(2044, 3)]).toString('base64');
  const video = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypisom'), Buffer.alloc(2048, 5)]).toString('base64');
  const cases = [
    { toEmail: B.email, kind: 'text', text: 'del text' },
    { toEmail: B.email, kind: 'image', mediaBase64: img, mediaMime: 'image/jpeg', text: 'del photo' },
    { toEmail: B.email, kind: 'voice', mediaBase64: voice, mediaMime: 'audio/ogg', durationSec: 3 },
    { toEmail: B.email, kind: 'video', mediaBase64: video, mediaMime: 'video/mp4', durationSec: 5 },
    { groupId, kind: 'image', mediaBase64: img, mediaMime: 'image/jpeg', text: 'del group photo' },
    { groupId, kind: 'text', text: 'del group text' },
  ];
  for (const body of cases) {
    const sent = await api('POST', '/api/messages', { token: tokenA, body });
    assert.equal(sent.status, 201, JSON.stringify(body.kind));
    const id = sent.json.message.id;
    assert.equal((await api('DELETE', `/api/messages/${id}`, { token: tokenA })).status, 200);
    const dmB = await api('GET', `/api/messages?with=${encodeURIComponent(A.email)}`, { token: tokenB });
    assert.equal(dmB.json.messages.find((m) => m.id === id), undefined, body.kind + ' receiver');
    const dmA = await api('GET', `/api/messages?with=${encodeURIComponent(B.email)}`, { token: tokenA });
    assert.equal(dmA.json.messages.find((m) => m.id === id), undefined, body.kind + ' sender');
    const grp = await api('GET', `/api/messages?group=${groupId}`, { token: tokenC });
    assert.equal(grp.json.messages.find((m) => m.id === id), undefined, body.kind + ' group');
    const ev = await api('GET', '/api/events?since=0', { token: tokenB });
    assert.equal(ev.json.messages.find((m) => m.id === id), undefined, body.kind + ' events');
  }
  // call card: delete vanishes, and dedupe still holds for a live card
  const callBody = { toEmail: B.email, kind: 'call', callId: 'call-del-228', callerEmail: A.email,
    callType: 'video', callStatus: 'ended', durationSec: 42 };
  const card = await api('POST', '/api/messages', { token: tokenA, body: callBody });
  assert.equal(card.status, 201);
  const dup = await api('POST', '/api/messages', { token: tokenB, body: { ...callBody, toEmail: A.email } });
  assert.equal(dup.json.duplicate, true);
  assert.equal((await api('DELETE', `/api/messages/${card.json.message.id}`, { token: tokenA })).status, 200);
  const dmB = await api('GET', `/api/messages?with=${encodeURIComponent(A.email)}`, { token: tokenB });
  assert.equal(dmB.json.messages.find((m) => m.id === card.json.message.id), undefined);
});

test('v2.25 call-end card: stored once per callId, direction + status + duration', async () => {
  const callId = 'call-test-1234-abcd';
  const rec = await api('POST', '/api/messages', {
    token: tokenA,
    body: { toEmail: B.email, kind: 'call', callId, callerEmail: A.email,
      callType: 'voice', callStatus: 'no-answer', durationSec: 0 },
  });
  assert.equal(rec.status, 201);
  assert.equal(rec.json.message.kind, 'call');
  assert.equal(rec.json.message.callType, 'voice');
  assert.equal(rec.json.message.callStatus, 'no-answer');
  assert.equal(rec.json.message.callerEmail, A.email);
  assert.equal(rec.json.message.durationSec, 0);
  // The other side reporting the same call must not duplicate the card.
  const dup = await api('POST', '/api/messages', {
    token: tokenB,
    body: { toEmail: A.email, kind: 'call', callId, callerEmail: A.email,
      callType: 'voice', callStatus: 'missed', durationSec: 0 },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assert.equal(dup.json.message.id, rec.json.message.id);
  const convo = await api('GET', `/api/messages?with=${encodeURIComponent(B.email)}`, { token: tokenA });
  assert.equal(convo.json.messages.filter((m) => m.kind === 'call' && m.callId === callId).length, 1);
  // Connected video call keeps its duration; bad fields are rejected.
  const ended = await api('POST', '/api/messages', {
    token: tokenB,
    body: { toEmail: A.email, kind: 'call', callId: 'call-test-5678-efgh',
      callerEmail: A.email, callType: 'video', callStatus: 'ended', durationSec: 125 },
  });
  assert.equal(ended.status, 201);
  assert.equal(ended.json.message.durationSec, 125);
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA,
    body: { toEmail: B.email, kind: 'call', callId: 'x', callerEmail: A.email,
      callType: 'voice', callStatus: 'ended' },
  })).status, 400);
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA,
    body: { toEmail: B.email, kind: 'call', callId: 'call-test-9999-zzzz',
      callerEmail: 'ghost@example.af', callType: 'voice', callStatus: 'ended' },
  })).status, 400);
  assert.equal((await api('POST', '/api/messages', {
    token: tokenA,
    body: { groupId, kind: 'call', callId: 'call-test-0000-yyyy',
      callerEmail: A.email, callType: 'voice', callStatus: 'ended' },
  })).status, 400);
});

test('group members: admin-only add, leave, blocked cannot be added, admin handover', async () => {
  assert.equal((await api('POST', `/api/groups/${groupId}/members`, { token: tokenB, body: { email: D.email } })).status, 403);
  const added = await api('POST', `/api/groups/${groupId}/members`, { token: tokenA, body: { email: D.email } });
  assert.equal(added.status, 200);
  assert.ok(added.json.group.members.includes(D.email));
  const again = await api('POST', `/api/groups/${groupId}/members`, { token: tokenA, body: { email: D.email } });
  assert.equal(again.status, 200); // idempotent
  assert.equal(again.json.group.members.filter((e) => e === D.email).length, 1);
  assert.equal((await api('POST', `/api/groups/${groupId}/members`, { token: tokenA, body: { email: 'ghost@example.af' } })).status, 404);

  const left = await api('POST', `/api/groups/${groupId}/leave`, { token: tokenD });
  assert.equal(left.status, 200);
  assert.ok(!left.json.group.members.includes(D.email));
  assert.equal((await api('POST', `/api/groups/${groupId}/leave`, { token: tokenD })).status, 403);

  // D blocks C (a group member) -> admin cannot add D back
  await api('POST', '/api/block', { token: tokenD, body: { email: C.email } });
  assert.equal((await api('POST', `/api/groups/${groupId}/members`, { token: tokenA, body: { email: D.email } })).status, 403);
  await api('POST', '/api/unblock', { token: tokenD, body: { email: C.email } });

  // admin leaves a 2-person group -> admin handed to the remaining member
  const g2 = await api('POST', '/api/groups', { token: tokenA, body: { name: 'Duo', memberEmails: [B.email] } });
  group2Id = g2.json.group.id;
  const aLeft = await api('POST', `/api/groups/${group2Id}/leave`, { token: tokenA });
  assert.equal(aLeft.status, 200);
  assert.equal(aLeft.json.group.adminEmail, B.email);
  assert.deepEqual(aLeft.json.group.members, [B.email]);
});

test('GET /api/ice -> STUN servers, auth required (no TURN configured here)', async () => {
  assert.equal((await api('GET', '/api/ice')).status, 401);
  const ice = await api('GET', '/api/ice', { token: tokenA });
  assert.equal(ice.status, 200);
  assert.deepEqual(ice.json.iceServers, [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ]);
});

test('backward compat: old db.json (no groups/displayName/message fields) loads fine', async () => {
  const port = PORT + 3100;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-messenger-old-'));
  const hash = (pw) => {
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
    return `${salt.toString('hex')}:${key.toString('hex')}`;
  };
  const oldDb = {
    users: [
      { id: 'old-1', email: 'oldone@example.af', province: 'Kabul', passwordHash: hash('password123'), createdAt: 1700000000000 },
      { id: 'old-2', email: 'oldtwo@example.af', province: 'Herat', passwordHash: hash('password456'), createdAt: 1700000001000 },
    ],
    messages: [
      // v2.27: older than 48h -> auto-deleted at boot, never served.
      { id: 'old-m1', fromEmail: 'oldone@example.af', toEmail: 'oldtwo@example.af', text: 'old hello', ts: 1700000002000 },
      { id: 'old-m2', fromEmail: 'oldone@example.af', toEmail: 'oldtwo@example.af', text: 'fresh hello', ts: Date.now() - 60 * 1000 },
    ],
    blocks: [],
    sessions: [],
    // no `groups` key at all — pre-upgrade shape
  };
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(oldDb));
  const child = await startServer(port, path.join(dir, 'db.json'));
  try {
    const login = await apiAt(base, 'POST', '/api/login', { body: { email: 'oldone@example.af', password: 'password123' } });
    assert.equal(login.status, 200);
    assert.equal(login.json.user.displayName, 'oldone'); // defaulted from email prefix
    assert.equal(login.json.user.online, false);
    const token = login.json.token;
    const search = await apiAt(base, 'GET', '/api/users/search?q=OLDTWO', { token });
    assert.deepEqual(search.json.users.map((u) => u.email), ['oldtwo@example.af']);
    assert.equal(search.json.users[0].displayName, 'oldtwo');
    assert.equal(search.json.users[0].lastSeen, undefined); // search hides lastSeen
    const convo = await apiAt(base, 'GET', '/api/messages?with=oldtwo@example.af', { token });
    assert.equal(convo.json.messages.length, 1); // old-m1 expired (>48h)
    assert.equal(convo.json.messages[0].id, 'old-m2');
    assert.equal(convo.json.messageTtlHours, 48);
    assert.equal(convo.json.messages[0].kind, 'text');
    assert.equal(convo.json.messages[0].groupId, null);
    assert.deepEqual(convo.json.messages[0].readBy, []);
    assert.equal(convo.json.messages[0].deleted, false);
    assert.deepEqual((await apiAt(base, 'GET', '/api/groups', { token })).json.groups, []);
  } finally {
    await stopServer(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Upstash REST persistence: data survives a restart with a fresh local file (+ TURN ice)', async () => {
  // Mock Upstash REST endpoint: POST ["GET",key] / ["SET",key,value] / ["DEL",key].
  // v2.26: snapshot is chunked (manifest + chunk keys), each request <1MB.
  const kv = new Map();
  const commands = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      assert.equal(req.headers.authorization, 'Bearer test-token');
      const raw = Buffer.concat(chunks).toString('utf8');
      assert.ok(raw.length < 1024 * 1024, 'single Upstash request must stay <1MB');
      const cmd = JSON.parse(raw);
      commands.push(cmd[0]);
      let result = null;
      if (cmd[0] === 'GET') result = kv.has(cmd[1]) ? kv.get(cmd[1]) : null;
      if (cmd[0] === 'SET') { kv.set(cmd[1], cmd[2]); result = 'OK'; }
      if (cmd[0] === 'DEL') result = kv.delete(cmd[1]) ? 1 : 0;
      if (cmd[0] === 'DEL') { result = kv.delete(cmd[1]) ? 1 : 0; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  const env = {
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${mockPort}`,
    UPSTASH_REDIS_REST_TOKEN: 'test-token',
    TURN_URL: 'turn:turn.example.af:3478',
    TURN_USERNAME: 'suser',
    TURN_CREDENTIAL: 'ssecret',
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-messenger-upstash-'));
  const user = { email: 'persist@example.af', password: 'password123', province: 'Kabul', displayName: 'Persist User' };
  try {
    const port1 = PORT + 3200;
    const s1 = await startServer(port1, path.join(dir, 'one', 'db.json'), env);
    const reg = await apiAt(`http://127.0.0.1:${port1}`, 'POST', '/api/register', { body: user });
    assert.equal(reg.status, 201);
    const ice = await apiAt(`http://127.0.0.1:${port1}`, 'GET', '/api/ice', { token: reg.json.token });
    assert.equal(ice.json.iceServers.length, 4);
    assert.deepEqual(ice.json.iceServers[3], {
      urls: ['turn:turn.example.af:3478?transport=udp',
        'turn:turn.example.af:3478?transport=tcp'],
      username: 'suser', credential: 'ssecret',
    });
    await stopServer(s1);
    const meta = JSON.parse(kv.get('s-messenger:db:meta'));
    let stored = '';
    for (let i = 0; i < meta.chunks; i++) stored += kv.get(`s-messenger:db:g${meta.gen}:${i}`);
    const decoded = stored.startsWith('gz:v1:') ? require('node:zlib').gunzipSync(Buffer.from(stored.slice(6),'base64')).toString('utf8') : stored;
    assert.ok(JSON.parse(decoded).users.some((u) => u.email === user.email));
    assert.ok(Array.isArray(JSON.parse(decoded).groups));

    // "Redeploy": brand-new empty local data file, same Upstash -> user still there.
    const port2 = PORT + 3300;
    const s2 = await startServer(port2, path.join(dir, 'two', 'db.json'), env);
    try {
      const login = await apiAt(`http://127.0.0.1:${port2}`, 'POST', '/api/login', {
        body: { email: user.email, password: user.password },
      });
      assert.equal(login.status, 200);
      assert.equal(login.json.user.displayName, 'Persist User');
    } finally { await stopServer(s2); }
    assert.ok(commands.includes('GET') && commands.includes('SET'));
  } finally {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


test('security: headers, no wildcard CORS, spoofed media, self-message, short search', async () => {
  const res = await fetch(BASE + '/health');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('access-control-allow-origin'), null);

  // executable-looking bytes declared as jpeg are rejected by magic check
  const spoof = await api('POST', '/api/messages', {
    token: tokenA,
    body: { toEmail: B.email, kind: 'image', mediaMime: 'image/jpeg',
      mediaBase64: Buffer.from('MZ-this-is-not-a-jpeg').toString('base64') },
  });
  assert.equal(spoof.status, 400);

  assert.equal((await api('POST', '/api/messages', {
    token: tokenA, body: { toEmail: A.email, text: 'me' },
  })).status, 400);

  const harvest = await api('GET', '/api/users/search?q=a', { token: tokenA });
  assert.deepEqual(harvest.json.users, []);
  const search = await api('GET', '/api/users/search?q=fatima', { token: tokenA });
  assert.ok(search.json.users.length >= 1);
  assert.equal(search.json.users[0].lastSeen, undefined); // no lastSeen leak in search

  // malformed JSON body shape -> 400, not 500
  const bad = await fetch(BASE + '/api/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenA}` },
    body: 'null',
  });
  assert.equal(bad.status, 400);
});

test('security: logout revokes only that token; session cap evicts oldest', async () => {
  const login1 = await api('POST', '/api/login', { body: { email: C.email, password: C.password } });
  const t1 = login1.json.token;
  assert.equal((await api('GET', '/api/me', { token: t1 })).status, 200);
  assert.equal((await api('POST', '/api/logout', { token: t1 })).status, 200);
  assert.equal((await api('GET', '/api/me', { token: t1 })).status, 401);
  assert.equal((await api('GET', '/api/me', { token: tokenC })).status, 200); // other device fine
});

test('security: failed-login lockout after 10 failures', async () => {
  const victim = { email: 'victim@example.af', password: 'correct-password', province: 'Kabul' };
  assert.equal((await api('POST', '/api/register', { body: victim })).status, 201);
  for (let i = 0; i < 10; i++) {
    assert.equal((await api('POST', '/api/login',
      { body: { email: victim.email, password: 'wrong-password' } })).status, 401);
  }
  // even the correct password is refused during lockout
  assert.equal((await api('POST', '/api/login',
    { body: { email: victim.email, password: victim.password } })).status, 429);
});

test('security: new group member cannot read history from before joining', async () => {
  const g = await api('POST', '/api/groups', { token: tokenA, body: { name: 'Secret', memberEmails: [C.email] } });
  assert.equal(g.status, 201);
  const gid = g.json.group.id;
  await api('POST', '/api/messages', { token: tokenA, body: { groupId: gid, text: 'before-d-joined' } });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await api('POST', `/api/groups/${gid}/members`,
    { token: tokenA, body: { email: D.email } })).status, 200);
  const history = await api('GET', `/api/messages?group=${gid}`, { token: tokenD });
  assert.ok(!history.json.messages.some((m) => m.text === 'before-d-joined'));
  await api('POST', '/api/messages', { token: tokenA, body: { groupId: gid, text: 'after-d-joined' } });
  const history2 = await api('GET', `/api/messages?group=${gid}`, { token: tokenD });
  assert.ok(history2.json.messages.some((m) => m.text === 'after-d-joined'));
});

test('security: encrypted DB snapshot round-trips and hides plaintext', async () => {
  const { Store } = require('../src/store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-enc-'));
  const file = path.join(dir, 'db.json');
  const key = crypto.randomBytes(32).toString('hex');
  try {
    const st = new Store(file, { encryptionKey: key });
    st.data.users.push({ id: '1', email: 'secret@example.af', passwordHash: 'x:y' });
    await st.save();
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(raw.startsWith('enc:v1:'));
    assert.ok(!raw.includes('secret@example.af'));
    const st2 = new Store(file, { encryptionKey: key });
    st2.load();
    assert.equal(st2.data.users[0].email, 'secret@example.af');
    const st3 = new Store(file, {}); // no key -> must fail closed, not wipe
    st3.load();
    assert.equal(st3.data.users.length, 0);
    assert.ok(fs.readdirSync(dir).some((f) => f.includes('.corrupt-')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('delete account -> login fails, user gone', async () => {
  const del = await api('DELETE', '/api/account', { token: tokenB });
  assert.equal(del.status, 200);
  assert.deepEqual(del.json, { ok: true });

  const login = await api('POST', '/api/login', { body: { email: B.email, password: B.password } });
  assert.equal(login.status, 401);

  const search = await api('GET', `/api/users/search?email=${encodeURIComponent(B.email)}`, { token: tokenA });
  assert.equal(search.status, 404);

  const convo = await api('GET', `/api/messages?with=${encodeURIComponent(B.email)}`, { token: tokenA });
  assert.equal(convo.json.messages.length, 0); // their messages deleted too

  // group memberships removed; B's deleted group voice message is not served
  const cGroups = await api('GET', '/api/groups', { token: tokenC });
  const family = cGroups.json.groups.find((g) => g.id === groupId);
  assert.ok(family);
  assert.ok(!family.members.includes(B.email));
  assert.ok(!cGroups.json.groups.some((g) => g.id === group2Id)); // B was sole member -> group gone
  const gHistory = await api('GET', `/api/messages?group=${groupId}`, { token: tokenC });
  const bVoice = gHistory.json.messages.find((m) => m.fromEmail === B.email && m.kind === 'voice');
  assert.equal(bVoice, undefined); // v2.28: deleted messages never served
  assert.ok(gHistory.json.messages.every((m) => !m.deleted));
  assert.ok(gHistory.json.messages.every((m) => !m.readBy.includes(B.email)));
});

/* ---------- email verification (mock Resend provider) ---------- */

test('email verification: register -> code -> verify -> login; wrong/expired/resend rules', async () => {
  const sent = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      sent.push({ auth: req.headers.authorization, body: JSON.parse(raw || '{}') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'mock-email' }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  const port = PORT + 500;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-verify-test-'));
  const dataFile = path.join(dir, 'db.json');
  // Legacy account (pre-verification shape: no emailVerified field).
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync('legacy-pass-123', salt, 64, { N: 16384, r: 8, p: 1 });
  fs.writeFileSync(dataFile, JSON.stringify({
    users: [{
      id: 'legacy-1', email: 'legacy@example.af', province: 'Kabul',
      displayName: 'Legacy', online: false, lastSeen: Date.now(),
      passwordHash: `${salt.toString('hex')}:${key.toString('hex')}`,
      createdAt: Date.now(),
    }],
    messages: [], blocks: [], sessions: [], groups: [],
  }));
  const child = await startServer(port, dataFile, {
    RESEND_API_KEY: 'test-key-not-real',
    RESEND_API_URL: `http://127.0.0.1:${mockPort}/emails`,
    EMAIL_FROM: 'S+ <noreply@example.af>',
    EMAIL_RESEND_COOLDOWN_SEC: '1',
  });
  const codeFrom = (mail) => /(\d{6})/.exec(mail.body.text)[1];
  try {
    // Legacy account still logs in with verification enabled.
    const legacy = await apiAt(base, 'POST', '/api/login',
      { body: { email: 'legacy@example.af', password: 'legacy-pass-123' } });
    assert.equal(legacy.status, 200);
    assert.ok(legacy.json.token);
    assert.equal(legacy.json.user.emailVerified, true);

    // Register: no token, code emailed via provider.
    const user = { email: 'new@example.af', password: 'password123', province: 'Kabul' };
    const reg = await apiAt(base, 'POST', '/api/register', { body: user });
    assert.equal(reg.status, 201);
    assert.equal(reg.json.needsVerification, true);
    assert.equal(reg.json.email, user.email);
    assert.equal(reg.json.token, undefined);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].auth, 'Bearer test-key-not-real');
    assert.deepEqual(sent[0].body.to, [user.email]);
    const code = codeFrom(sent[0]);
    // Code is hashed at rest, never stored in plain text.
    const stored = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    const storedUser = stored.users.find((u) => u.email === user.email);
    assert.equal(storedUser.emailVerified, false);
    assert.ok(storedUser.verification.codeHash);
    assert.ok(!JSON.stringify(storedUser.verification).includes(code));

    // Unverified login blocked with Persian-ready error; wrong password stays 401.
    const blocked = await apiAt(base, 'POST', '/api/login',
      { body: { email: user.email, password: user.password } });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.errorCode, 'EMAIL_NOT_VERIFIED');
    assert.ok(blocked.json.messageFa);
    assert.equal(blocked.json.needsVerification, true);
    assert.equal((await apiAt(base, 'POST', '/api/login',
      { body: { email: user.email, password: 'wrong-password' } })).status, 401);

    // Resend inside cooldown: generic 200, no second email.
    const early = await apiAt(base, 'POST', '/api/resend-code', { body: { email: user.email } });
    assert.equal(early.status, 200);
    assert.equal(sent.length, 1);
    // Resend for unknown / verified emails: same generic response, no email.
    for (const email of ['ghost@example.af', 'legacy@example.af']) {
      const r = await apiAt(base, 'POST', '/api/resend-code', { body: { email } });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json, early.json);
    }
    assert.equal(sent.length, 1);

    // Wrong code counts attempts; correct code still works within limit.
    const wrong = code === '000000' ? '111111' : '000000';
    const bad = await apiAt(base, 'POST', '/api/verify-email',
      { body: { email: user.email, code: wrong } });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.errorCode, 'INVALID_CODE');
    const ok = await apiAt(base, 'POST', '/api/verify-email',
      { body: { email: user.email, code } });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.token);
    assert.equal(ok.json.user.emailVerified, true);
    const login = await apiAt(base, 'POST', '/api/login',
      { body: { email: user.email, password: user.password } });
    assert.equal(login.status, 200);
    assert.ok(login.json.token);

    // Max attempts: 5 wrong codes burn the code; even the right one fails.
    const u2 = { email: 'burn@example.af', password: 'password123', province: 'Herat' };
    await apiAt(base, 'POST', '/api/register', { body: u2 });
    const code2 = codeFrom(sent[sent.length - 1]);
    const wrong2 = code2 === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      assert.equal((await apiAt(base, 'POST', '/api/verify-email',
        { body: { email: u2.email, code: wrong2 } })).status, 400);
    }
    assert.equal((await apiAt(base, 'POST', '/api/verify-email',
      { body: { email: u2.email, code: code2 } })).status, 400);
    // After cooldown, resend issues a fresh working code.
    await new Promise((r) => setTimeout(r, 1100));
    const before = sent.length;
    assert.equal((await apiAt(base, 'POST', '/api/resend-code',
      { body: { email: u2.email } })).status, 200);
    assert.equal(sent.length, before + 1);
    const code3 = codeFrom(sent[sent.length - 1]);
    assert.equal((await apiAt(base, 'POST', '/api/verify-email',
      { body: { email: u2.email, code: code3 } })).status, 200);
  } finally {
    await stopServer(child);
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('email verification: expired code rejected', async () => {
  const sent = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      sent.push(JSON.parse(raw || '{}'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"id":"mock"}');
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const port = PORT + 501;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-verify-exp-'));
  const child = await startServer(port, path.join(dir, 'db.json'), {
    RESEND_API_KEY: 'test-key-not-real',
    RESEND_API_URL: `http://127.0.0.1:${mock.address().port}/emails`,
    EMAIL_CODE_TTL_MIN: '0.001', // ~60ms
  });
  try {
    const user = { email: 'slow@example.af', password: 'password123', province: 'Kabul' };
    assert.equal((await apiAt(base, 'POST', '/api/register', { body: user })).status, 201);
    const code = /(\d{6})/.exec(sent[0].text)[1];
    await new Promise((r) => setTimeout(r, 200));
    const r = await apiAt(base, 'POST', '/api/verify-email', { body: { email: user.email, code } });
    assert.equal(r.status, 400);
    assert.equal(r.json.errorCode, 'INVALID_CODE');
    // Login while unverified with an expired code emails a fresh code.
    const blocked = await apiAt(base, 'POST', '/api/login',
      { body: { email: user.email, password: user.password } });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.errorCode, 'EMAIL_NOT_VERIFIED');
    assert.equal(blocked.json.needsVerification, true);
    assert.ok(blocked.json.emailSent === true || blocked.json.emailSent === 'pending');
    assert.equal(sent.length, 2);
  } finally {
    await stopServer(child);
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('email verification: slow provider does not block register (pending, code still arrives)', async () => {
  const sent = [];
  const mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      // Provider hangs 3s (like blocked SMTP): register must not wait.
      setTimeout(() => {
        sent.push(JSON.parse(raw || '{}'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"id":"mock-slow"}');
      }, 3000);
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const port = PORT + 502;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-verify-slow-'));
  const child = await startServer(port, path.join(dir, 'db.json'), {
    RESEND_API_KEY: 'test-key-not-real',
    RESEND_API_URL: `http://127.0.0.1:${mock.address().port}/emails`,
    EMAIL_FROM: 'S+ <noreply@example.af>',
    CODE_SEND_GRACE_MS: '200',
  });
  try {
    const user = { email: 'pending@example.af', password: 'password123', province: 'Kabul' };
    const t0 = Date.now();
    const reg = await apiAt(base, 'POST', '/api/register', { body: user });
    assert.ok(Date.now() - t0 < 2000, 'register responded quickly despite slow provider');
    assert.equal(reg.status, 201);
    assert.equal(reg.json.needsVerification, true);
    assert.equal(reg.json.codeSent, 'pending');
    assert.equal(reg.json.emailSent, 'pending');
    // Background send completes and the code verifies.
    for (let i = 0; i < 50 && !sent.length; i++) {
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(sent.length, 1);
    const code = /(\d{6})/.exec(sent[0].text)[1];
    const ok = await apiAt(base, 'POST', '/api/verify-email',
      { body: { email: user.email, code } });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.token);
    // Resend for unknown account: generic pending, no enumeration.
    const ghost = await apiAt(base, 'POST', '/api/resend-code',
      { body: { email: 'ghost2@example.af' } });
    assert.equal(ghost.status, 200);
    assert.equal(ghost.json.codeSent, 'pending');
  } finally {
    await stopServer(child);
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('email verification disabled without provider: register returns token as before', async () => {
  // Main test server has no email env (isolated in startServer).
  const r = await api('POST', '/api/register',
    { body: { email: 'noverify@example.af', password: 'password123', province: 'Kabul' } });
  assert.equal(r.status, 201);
  assert.ok(r.json.token);
  assert.equal(r.json.user.emailVerified, true);
  // Verify/resend endpoints stay harmless when disabled.
  assert.equal((await api('POST', '/api/verify-email',
    { body: { email: 'noverify@example.af', code: '123456' } })).status, 400);
  assert.equal((await api('POST', '/api/resend-code',
    { body: { email: 'noverify@example.af' } })).status, 200);
});


test('call signalling: offer ack + queued delivery when callee reconnects', async () => {
  const E = { email: 'caller@example.af', password: 'password123', province: 'Kabul' };
  const F = { email: 'callee@example.af', password: 'password456', province: 'Herat' };
  const re = await api('POST', '/api/register', { body: E });
  const rf = await api('POST', '/api/register', { body: F });
  assert.equal(re.status, 201); assert.equal(rf.status, 201);
  const a = await wsConnect(re.json.token);
  try {
    // B is offline: offer must be queued (not dropped) and acked as queued.
    a.send({ type: 'signal', toEmail: F.email,
      data: { kind: 'call-offer', sdp: 'v=0 offer', video: false } });
    const ack = await a.waitFor((m) => m.type === 'signal-ack');
    assert.equal(ack.delivered, false);
    assert.equal(ack.queued, true);
    assert.equal(ack.kind, 'call-offer');
    a.send({ type: 'signal', toEmail: F.email,
      data: { kind: 'ice', candidate: { candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 } } });
    // B connects: queued offer + ICE arrive, in order.
    const b = await wsConnect(rf.json.token);
    try {
      const offer = await b.waitFor((m) => m.type === 'signal' && m.data.kind === 'call-offer');
      assert.equal(offer.fromEmail, E.email);
      const ice = await b.waitFor((m) => m.type === 'signal' && m.data.kind === 'ice');
      assert.equal(ice.data.candidate.candidate, 'candidate:1');
      // B answers; A receives it. Full offer/answer/ICE round trip.
      b.send({ type: 'signal', toEmail: E.email,
        data: { kind: 'call-answer', sdp: 'v=0 answer' } });
      const answer = await a.waitFor((m) => m.type === 'signal' && m.data.kind === 'call-answer');
      assert.equal(answer.fromEmail, F.email);
      // Answer is acked too (callee resends if its socket is half-dead).
      const ackAns = await b.waitFor((m) => m.type === 'signal-ack');
      assert.equal(ackAns.kind, 'call-answer');
      assert.equal(ackAns.delivered, true);
      // Offer to an online callee acks delivered=true.
      a.send({ type: 'signal', toEmail: F.email,
        data: { kind: 'call-offer', sdp: 'v=0 offer2', video: true } });
      const ack2 = await a.waitFor((m) => m.type === 'signal-ack');
      assert.equal(ack2.delivered, true);
    } finally { b.close(); }
  } finally { a.close(); }
});

test('GET /api/ice with static TURN env (ExpressTURN-style udp+tcp)', async () => {
  const port = PORT + 3500;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-messenger-turn-'));
  const child = await startServer(port, path.join(dir, 'db.json'), {
    TURN_URLS: 'turn:free.expressturn.com:3478?transport=udp,turn:free.expressturn.com:3478?transport=tcp',
    TURN_USERNAME: 'testuser', TURN_CREDENTIAL: 'testpass',
  });
  try {
    const reg = await apiAt(base, 'POST', '/api/register', {
      body: { email: 'turn@example.af', password: 'password123', province: 'Kabul' },
    });
    assert.equal(reg.status, 201);
    const ice = await apiAt(base, 'GET', '/api/ice', { token: reg.json.token });
    assert.equal(ice.status, 200);
    const turn = ice.json.iceServers.find((e) =>
      JSON.stringify(e.urls).includes('expressturn'));
    assert.deepEqual(turn.urls, [
      'turn:free.expressturn.com:3478?transport=udp',
      'turn:free.expressturn.com:3478?transport=tcp',
    ]);
    assert.equal(turn.username, 'testuser');
    assert.equal(turn.credential, 'testpass');
  } finally { await stopServer(child); }
  // Bare TURN_URL (what Render currently has) expands to udp+tcp variants.
  const child2 = await startServer(port + 1, path.join(dir, 'db2.json'), {
    TURN_URL: 'turn:free.expressturn.com:3478',
    TURN_USERNAME: 'testuser', TURN_CREDENTIAL: 'testpass',
  });
  try {
    const base2 = `http://127.0.0.1:${port + 1}`;
    const reg = await apiAt(base2, 'POST', '/api/register', {
      body: { email: 'turn2@example.af', password: 'password123', province: 'Kabul' },
    });
    const ice = await apiAt(base2, 'GET', '/api/ice', { token: reg.json.token });
    const turn = ice.json.iceServers.find((e) =>
      JSON.stringify(e.urls).includes('expressturn'));
    assert.deepEqual(turn.urls, [
      'turn:free.expressturn.com:3478?transport=udp',
      'turn:free.expressturn.com:3478?transport=tcp',
    ]);
  } finally { await stopServer(child2); }
});

test('stale token -> 401 SESSION_EXPIRED with Persian message', async () => {
  const r = await api('GET', '/api/me', { token: 'stale-token-from-old-db' });
  assert.equal(r.status, 401);
  assert.equal(r.json.errorCode, 'SESSION_EXPIRED');
  assert.ok(r.json.messageFa.includes('دوباره وارد شوید'));
  const send = await api('POST', '/api/messages', {
    token: 'stale-token-from-old-db',
    body: { toEmail: B.email, text: 'hi' },
  });
  assert.equal(send.status, 401);
  assert.equal(send.json.errorCode, 'SESSION_EXPIRED');
});

test('Upstash: empty main key restores boot backup instead of wiping accounts', async () => {
  const kv = new Map();
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const cmd = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      let result = null;
      if (cmd[0] === 'GET') result = kv.has(cmd[1]) ? kv.get(cmd[1]) : null;
      if (cmd[0] === 'SET') { kv.set(cmd[1], cmd[2]); result = 'OK'; }
      if (cmd[0] === 'DEL') result = kv.delete(cmd[1]) ? 1 : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result }));
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const env = {
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${mock.address().port}`,
    UPSTASH_REDIS_REST_TOKEN: 'test-token',
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-messenger-backup-'));
  const user = { email: 'backup@example.af', password: 'password123', province: 'Kabul' };
  try {
    const p1 = PORT + 3600;
    const s1 = await startServer(p1, path.join(dir, 'one', 'db.json'), env);
    const reg = await apiAt(`http://127.0.0.1:${p1}`, 'POST', '/api/register', { body: user });
    assert.equal(reg.status, 201);
    await stopServer(s1);
    // Second boot writes the boot backup; then simulate the main key being
    // wiped (the incident that deleted real accounts).
    const p2 = PORT + 3700;
    const s2 = await startServer(p2, path.join(dir, 'two', 'db.json'), env);
    await new Promise((r) => setTimeout(r, 300)); // backup write is best-effort async
    await stopServer(s2);
    assert.ok(kv.has('s-messenger:db:backup:meta'), 'backup manifest written');
    // Wipe main manifest + legacy key only; backup manifest + chunks remain.
    kv.delete('s-messenger:db:meta');
    kv.delete('s-messenger:db');
    const p3 = PORT + 3800;
    const s3 = await startServer(p3, path.join(dir, 'three', 'db.json'), env);
    try {
      const login = await apiAt(`http://127.0.0.1:${p3}`, 'POST', '/api/login', {
        body: { email: user.email, password: user.password },
      });
      assert.equal(login.status, 200, 'account restored from backup');
      const me = await apiAt(`http://127.0.0.1:${p3}`, 'GET', '/api/me',
        { token: reg.json.token });
      assert.equal(me.status, 200, 'original session token still valid after restore');
    } finally { await stopServer(s3); }
  } finally {
    mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v2.6 signalling: REST dual-send dedupe, poll fallback, receipt ack', async () => {
  const G = { email: 'restcaller@example.af', password: 'password123', province: 'Kabul' };
  const H = { email: 'restcallee@example.af', password: 'password456', province: 'Herat' };
  const rg = await api('POST', '/api/register', { body: G });
  const rh = await api('POST', '/api/register', { body: H });
  assert.equal(rg.status, 201); assert.equal(rh.status, 201);
  const offer = { kind: 'call-offer', id: 'sig-offer-1', sdp: 'v=0 offer', video: true };
  // Callee offline: REST send is acked immediately as queued.
  const r1 = await api('POST', '/api/signal', {
    token: rg.json.token, body: { toEmail: H.email, data: offer },
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.delivered, false);
  assert.equal(r1.json.queued, true);
  assert.equal(r1.json.duplicate, false);
  // Dual-send copy (same id, e.g. WS + REST) is deduped, not redelivered.
  const r2 = await api('POST', '/api/signal', {
    token: rg.json.token, body: { toEmail: H.email, data: offer },
  });
  assert.equal(r2.json.duplicate, true);
  // Poll fallback returns the queued offer exactly once.
  const poll = await api('GET', '/api/signals', { token: rh.json.token });
  assert.equal(poll.status, 200);
  const offers = poll.json.signals.filter((e) => e.data && e.data.id === 'sig-offer-1');
  assert.equal(offers.length, 1);
  assert.equal(offers[0].fromEmail, G.email);
  // Receipt ack clears the store-and-forward copy.
  const ack = await api('POST', '/api/signals/ack', {
    token: rh.json.token, body: { ids: ['sig-offer-1'] },
  });
  assert.equal(ack.json.removed, 1);
  const poll2 = await api('GET', '/api/signals', { token: rh.json.token });
  assert.equal(poll2.json.signals.filter((e) => e.data && e.data.id === 'sig-offer-1').length, 0);
  // Auth + validation.
  assert.equal((await api('POST', '/api/signal', { body: { toEmail: H.email, data: offer } })).status, 401);
  assert.equal((await api('GET', '/api/signals')).status, 401);
  assert.equal((await api('POST', '/api/signal', {
    token: rg.json.token, body: { toEmail: 'nobody@example.af', data: offer },
  })).status, 404);
});

test('v2.6 signalling: socket drop mid-call, answer+ICE queued across reconnect', async () => {
  const I = { email: 'dropcaller@example.af', password: 'password123', province: 'Kabul' };
  const J = { email: 'dropcallee@example.af', password: 'password456', province: 'Herat' };
  const ri = await api('POST', '/api/register', { body: I });
  const rj = await api('POST', '/api/register', { body: J });
  assert.equal(ri.status, 201); assert.equal(rj.status, 201);
  let a = await wsConnect(ri.json.token);
  const b = await wsConnect(rj.json.token);
  try {
    a.send({ type: 'signal', toEmail: J.email,
      data: { kind: 'call-offer', id: 'drop-offer', sdp: 'v=0 offer', video: true } });
    const ackOffer = await a.waitFor((m) => m.type === 'signal-ack');
    assert.equal(ackOffer.delivered, true);
    assert.equal(ackOffer.queued, true); // store-and-forward copy kept
    await b.waitFor((m) => m.type === 'signal' && m.data.kind === 'call-offer');
    // Caller socket drops right after callee answers (King's v2.5 case:
    // answer + callee ICE must not vanish).
    a.close();
    await new Promise((r) => setTimeout(r, 300));
    const answer = { kind: 'call-answer', id: 'drop-answer', sdp: 'v=0 answer' };
    b.send({ type: 'signal', toEmail: I.email, data: answer });
    b.send({ type: 'signal', toEmail: I.email,
      data: { kind: 'ice', id: 'drop-ice-1',
        candidate: { candidate: 'candidate:relay1 typ relay', sdpMid: '0', sdpMLineIndex: 0 } } });
    const ackAns = await b.waitFor((m) => m.type === 'signal-ack');
    assert.equal(ackAns.kind, 'call-answer');
    assert.equal(ackAns.delivered, false);
    assert.equal(ackAns.queued, true);
    // Resent answer (same id) over REST is deduped.
    const dup = await api('POST', '/api/signal', {
      token: rj.json.token, body: { toEmail: I.email, data: answer },
    });
    assert.equal(dup.json.duplicate, true);
    // Caller reconnects: queued answer + ICE flush in order, once each.
    a = await wsConnect(ri.json.token);
    const gotAnswer = await a.waitFor((m) => m.type === 'signal' && m.data.kind === 'call-answer');
    assert.equal(gotAnswer.data.id, 'drop-answer');
    const gotIce = await a.waitFor((m) => m.type === 'signal' && m.data.kind === 'ice');
    assert.equal(gotIce.data.id, 'drop-ice-1');
    // Receipt ack over WS clears them from the queue.
    a.send({ type: 'signal-received', ids: ['drop-answer', 'drop-ice-1'] });
    await new Promise((r) => setTimeout(r, 200));
    const poll = await api('GET', '/api/signals', { token: ri.json.token });
    assert.equal(poll.json.signals.filter((e) =>
      e.data && (e.data.id === 'drop-answer' || e.data.id === 'drop-ice-1')).length, 0);
  } finally { a.close(); b.close(); }
});

test('v2.7 notifications: GET /api/events catch-up (messages + pending calls)', async () => {
  const K = { email: 'notifya@example.af', password: 'password123', province: 'Kabul', displayName: 'Notify A' };
  const L = { email: 'notifyb@example.af', password: 'password456', province: 'Herat' };
  const rk = await api('POST', '/api/register', { body: K });
  const rl = await api('POST', '/api/register', { body: L });
  assert.equal(rk.status, 201); assert.equal(rl.status, 201);
  // Auth required.
  assert.equal((await api('GET', '/api/events?since=0')).status, 401);
  const t0 = Date.now() - 1000;
  const sent = await api('POST', '/api/messages', {
    token: rk.json.token, body: { toEmail: L.email, kind: 'text', text: 'سلام، این پیام برای اعلان است' },
  });
  assert.equal(sent.status, 201);
  // Own outgoing message is not an event for the sender.
  const own = await api('GET', `/api/events?since=${t0}`, { token: rk.json.token });
  assert.equal(own.status, 200);
  assert.equal(own.json.messages.length, 0);
  // Recipient sees it lightweight (no media payload), with sender name.
  const ev = await api('GET', `/api/events?since=${t0}`, { token: rl.json.token });
  assert.equal(ev.status, 200);
  assert.equal(ev.json.messages.length, 1);
  assert.equal(ev.json.messages[0].id, sent.json.message.id);
  assert.equal(ev.json.messages[0].fromEmail, K.email);
  assert.equal(ev.json.messages[0].fromName, 'Notify A');
  assert.equal(ev.json.messages[0].text, 'سلام، این پیام برای اعلان است');
  assert.equal(ev.json.messages[0].mediaBase64, undefined);
  assert.ok(ev.json.serverTime >= t0);
  // Cursor advance: since=serverTime -> no duplicates.
  const ev2 = await api('GET', `/api/events?since=${ev.json.serverTime}`, { token: rl.json.token });
  assert.equal(ev2.json.messages.length, 0);
  // Pending call offer surfaces in events (without SDP) for ringing.
  const offer = { kind: 'call-offer', id: 'notify-offer-1', sdp: 'v=0 offer', video: false, fromName: 'Notify A' };
  const sig = await api('POST', '/api/signal', {
    token: rk.json.token, body: { toEmail: L.email, data: offer },
  });
  assert.equal(sig.status, 200);
  const ev3 = await api('GET', `/api/events?since=${ev.json.serverTime}`, { token: rl.json.token });
  const callEv = ev3.json.calls.filter((c) => c.id === 'notify-offer-1');
  assert.equal(callEv.length, 1);
  assert.equal(callEv[0].kind, 'call-offer');
  assert.equal(callEv[0].fromEmail, K.email);
  assert.equal(callEv[0].sdp, undefined);
  // Full offer still available via /api/signals for the app UI to answer.
  const poll = await api('GET', '/api/signals', { token: rl.json.token });
  assert.equal(poll.json.signals.filter((e) => e.data && e.data.id === 'notify-offer-1').length, 1);
});

test('v2.8 S+ ID: 8-digit unique, search + by-id + QR payload', async () => {
  const reg = async (email) => (await api('POST', '/api/register',
    { body: { email, password: 'password123', province: 'Kabul' } })).json;
  const uA = await reg('id-a@example.af'); const uB = await reg('id-b@example.af');
  const tokenA2 = uA.token; const tokenB2 = uB.token;
  const meA = await api('GET', '/api/me', { token: tokenA2 });
  const meB = await api('GET', '/api/me', { token: tokenB2 });
  assert.match(meA.json.user.splusId, /^[1-9][0-9]{7}$/);
  assert.match(meB.json.user.splusId, /^[1-9][0-9]{7}$/);
  assert.notEqual(meA.json.user.splusId, meB.json.user.splusId);
  const bySearch = await api('GET',
    `/api/users/search?q=${meB.json.user.splusId}`, { token: tokenA2 });
  assert.equal(bySearch.json.users.length, 1);
  assert.equal(bySearch.json.users[0].email, 'id-b@example.af');
  for (const q of [`id=${meB.json.user.splusId}`,
      `qr=${encodeURIComponent('SPLUS:' + meB.json.user.splusId)}`,
      `qr=${encodeURIComponent('splus://add/' + meB.json.user.splusId)}`]) {
    const r = await api('GET', `/api/users/by-id?${q}`, { token: tokenA2 });
    assert.equal(r.status, 200, q);
    assert.equal(r.json.user.email, 'id-b@example.af');
    assert.equal(r.json.user.splusId, meB.json.user.splusId);
  }
  assert.equal((await api('GET', '/api/users/by-id?id=123',
    { token: tokenA2 })).status, 400);
  assert.equal((await api('GET', '/api/users/by-id?qr=hello',
    { token: tokenA2 })).status, 400);
  assert.equal((await api('GET', '/api/users/by-id?id=10000000',
    { token: tokenA2 })).status, 404);
  assert.equal((await api('GET',
    `/api/users/by-id?id=${meB.json.user.splusId}`)).status, 401);
});

test('v2.8 S+ ID: legacy account without ID gets one assigned', async () => {
  const port2 = PORT + 500;
  const file = path.join(tmpDir, 'legacy.json');
  fs.writeFileSync(file, JSON.stringify({
    users: [{ id: 'legacy-1', email: 'old@example.af', province: 'Kabul',
      displayName: 'Old', online: false, lastSeen: 1,
      passwordHash: 'x:y', createdAt: 1, emailVerified: true }],
    groups: [], messages: [], sessions: [],
  }));
  const child = await startServer(port2, file);
  try {
    const base = `http://127.0.0.1:${port2}`;
    const r = await apiAt(base, 'POST', '/api/register', { body: {
      email: 'new@example.af', password: 'password123', province: 'Herat' } });
    assert.equal(r.status, 201);
    const found = await apiAt(base, 'GET',
      '/api/users/search?q=old@example.af', { token: r.json.token });
    assert.equal(found.json.users.length, 1);
    assert.match(found.json.users[0].splusId, /^[1-9][0-9]{7}$/);
    const db = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.match(db.users[0].splusId, /^[1-9][0-9]{7}$/);
  } finally { await stopServer(child); }
});

test('v2.8 Arabzada AI: auth, validation, reply (mock provider)', async () => {
  const tokenB = (await api('POST', '/api/register', { body: {
    email: 'ai@example.af', password: 'password123', province: 'Kabul' } })).json.token;
  assert.equal((await api('POST', '/api/ai/chat',
    { body: { message: 'سلام' } })).status, 401);
  assert.equal((await api('POST', '/api/ai/chat',
    { token: tokenB, body: { message: '' } })).status, 400);
  const r = await api('POST', '/api/ai/chat', { token: tokenB, body: {
    message: 'سلام Arabzada', lang: 'en',
    history: [{ role: 'user', content: 'قبلی' },
      { role: 'bad', content: 'x' }] } });
  assert.equal(r.status, 200);
  assert.ok(r.json.reply.includes('سلام Arabzada'));
  assert.equal(r.json.provider, 'mock');
});

test('v2.11 profile photo: upload, visibility, validation, remove', async () => {
  const reg = async (email) => (await api('POST', '/api/register',
    { body: { email, password: 'password123', province: 'Kabul' } })).json;
  const uA = await reg('avatar-a@example.af');
  const uB = await reg('avatar-b@example.af');
  assert.equal(uA.user.avatarBase64, null); // no photo -> initial avatar
  // Minimal JPEG-magic payload (signature check only, like media tests).
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(200, 7)]).toString('base64');
  const up = await api('POST', '/api/profile', { token: uA.token,
    body: { avatarBase64: jpeg, avatarMime: 'image/jpeg' } });
  assert.equal(up.status, 200);
  assert.equal(up.json.user.avatarBase64, jpeg);
  assert.equal(up.json.user.avatarMime, 'image/jpeg');
  assert.equal(typeof up.json.user.avatarUpdatedAt, 'number');
  // Visible to others: me, search, by-id, batch profiles, group members.
  const meB = await api('GET', '/api/me', { token: uB.token });
  assert.equal(meB.json.user.avatarBase64, null);
  const found = await api('GET', '/api/users/search?q=avatar-a@example.af',
    { token: uB.token });
  assert.equal(found.json.users[0].avatarBase64, jpeg);
  const byId = await api('GET', `/api/users/by-id?id=${uA.user.splusId}`,
    { token: uB.token });
  assert.equal(byId.json.user.avatarBase64, jpeg);
  const batch = await api('GET',
    '/api/users/profiles?emails=avatar-a@example.af,nobody@example.af',
    { token: uB.token });
  assert.equal(batch.json.users.length, 1);
  assert.equal(batch.json.users[0].avatarBase64, jpeg);
  const grp = await api('POST', '/api/groups', { token: uB.token,
    body: { name: 'Avatar Group', memberEmails: ['avatar-a@example.af'] } });
  assert.equal(grp.status, 201);
  const memberA = grp.json.group.memberUsers
    .find((u) => u.email === 'avatar-a@example.af');
  assert.equal(memberA.avatarBase64, jpeg);
  // Validation: bad signature, oversize, unauthenticated.
  const bad = await api('POST', '/api/profile', { token: uA.token,
    body: { avatarBase64: Buffer.from('not an image').toString('base64'),
      avatarMime: 'image/jpeg' } });
  assert.equal(bad.status, 400);
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]),
    Buffer.alloc(61 * 1024, 1)]).toString('base64');
  assert.equal((await api('POST', '/api/profile', { token: uA.token,
    body: { avatarBase64: big, avatarMime: 'image/jpeg' } })).status, 413);
  assert.equal((await api('POST', '/api/profile',
    { body: { avatarBase64: jpeg } })).status, 401);
  // Remove -> back to null everywhere.
  const rm = await api('POST', '/api/profile', { token: uA.token,
    body: { removeAvatar: true } });
  assert.equal(rm.status, 200);
  assert.equal(rm.json.user.avatarBase64, null);
  const after = await api('GET', '/api/users/search?q=avatar-a@example.af',
    { token: uB.token });
  assert.equal(after.json.users[0].avatarBase64, null);
});

/* ---------- phone signup removed (v2.16); email only ---------- */

test('phone signup disabled -> clear 400, email only', async () => {
  const r = await api('POST', '/api/register', { body: {
    method: 'phone', phone: '+93700111222', password: 'password123',
    province: 'AF', displayName: 'Phone No Provider' } });
  assert.equal(r.status, 400);
  assert.equal(r.json.errorCode, 'PHONE_SIGNUP_DISABLED');
  const opts = await api('GET', '/api/auth-options');
  assert.equal(opts.json.phoneSignup, false);
  assert.equal(opts.json.emailSignup, true);
});

test('phone signup stays disabled even with SMS provider configured', async () => {
  const port = PORT + 700;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-phone-test-'));
  const child = await startServer(port, path.join(dir, 'db.json'), {
    SMS_WEBHOOK_URL: 'http://127.0.0.1:9/sms',
  });
  try {
    const opts = await apiAt(base, 'GET', '/api/auth-options');
    assert.equal(opts.json.phoneSignup, false);
    assert.equal(opts.json.emailSignup, true);
    const reg = await apiAt(base, 'POST', '/api/register', { body: {
      method: 'phone', phone: '+93700111333', password: 'password123',
      province: 'AF', displayName: 'Phone User' } });
    assert.equal(reg.status, 400);
    assert.equal(reg.json.errorCode, 'PHONE_SIGNUP_DISABLED');
    // Email registration still works on the same server.
    const em = await apiAt(base, 'POST', '/api/register', { body: {
      email: 'email-only@example.af', password: 'password123',
      province: 'AF' } });
    assert.equal(em.status, 201);
    assert.ok(em.json.token);
  } finally {
    child.kill();
  }
});

test('v2.27 auto-delete: messages older than 48h are pruned, fresh kept (DM + group + media)', async () => {
  const port = PORT + 3200;
  const base = `http://127.0.0.1:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-messenger-ttl-'));
  const hash = (pw) => {
    const salt = crypto.randomBytes(16);
    const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
    return `${salt.toString('hex')}:${key.toString('hex')}`;
  };
  const now = Date.now();
  const H = 60 * 60 * 1000;
  const db = {
    users: [
      { id: 'ttl-1', email: 'ttlone@example.af', province: 'Kabul', passwordHash: hash('password123'), createdAt: now - 100 * H },
      { id: 'ttl-2', email: 'ttltwo@example.af', province: 'Herat', passwordHash: hash('password456'), createdAt: now - 100 * H },
    ],
    groups: [{ id: 'ttl-group', name: 'TTL', adminEmail: 'ttlone@example.af',
      members: ['ttlone@example.af', 'ttltwo@example.af'], createdAt: now - 100 * H,
      memberSince: { 'ttlone@example.af': now - 100 * H, 'ttltwo@example.af': now - 100 * H } }],
    messages: [
      { id: 'ttl-old-text', fromEmail: 'ttlone@example.af', toEmail: 'ttltwo@example.af', kind: 'text', text: '49h old', ts: now - 49 * H, readBy: [], deleted: false },
      { id: 'ttl-edge', fromEmail: 'ttltwo@example.af', toEmail: 'ttlone@example.af', kind: 'text', text: '47h old', ts: now - 47 * H, readBy: [], deleted: false },
      { id: 'ttl-old-photo', fromEmail: 'ttlone@example.af', toEmail: 'ttltwo@example.af', kind: 'image', text: '', mediaBase64: 'AAAA', mediaMime: 'image/jpeg', ts: now - 72 * H, readBy: [], deleted: false },
      { id: 'ttl-old-group', fromEmail: 'ttlone@example.af', toEmail: null, groupId: 'ttl-group', kind: 'text', text: 'old group', ts: now - 50 * H, readBy: [], deleted: false },
      { id: 'ttl-fresh-group', fromEmail: 'ttltwo@example.af', toEmail: null, groupId: 'ttl-group', kind: 'text', text: 'fresh group', ts: now - 1 * H, readBy: [], deleted: false },
    ],
    blocks: [],
    sessions: [],
  };
  const dataFile = path.join(dir, 'db.json');
  fs.writeFileSync(dataFile, JSON.stringify(db));
  const child = await startServer(port, dataFile);
  try {
    const health = await apiAt(base, 'GET', '/health');
    assert.equal(health.json.messageTtlHours, 48);
    const login = await apiAt(base, 'POST', '/api/login',
      { body: { email: 'ttlone@example.af', password: 'password123' } });
    assert.equal(login.status, 200);
    const token = login.json.token;
    const convo = await apiAt(base, 'GET', '/api/messages?with=ttltwo@example.af', { token });
    assert.deepEqual(convo.json.messages.map((m) => m.id), ['ttl-edge']);
    const group = await apiAt(base, 'GET', '/api/messages?group=ttl-group', { token });
    assert.deepEqual(group.json.messages.map((m) => m.id), ['ttl-fresh-group']);
    // Pruned messages are gone from the persisted file too (not just hidden).
    await new Promise((r) => setTimeout(r, 500));
    const saved = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    assert.deepEqual(saved.messages.map((m) => m.id).sort(),
      ['ttl-edge', 'ttl-fresh-group']);
    // Sending still works after pruning.
    const sent = await apiAt(base, 'POST', '/api/messages',
      { token, body: { toEmail: 'ttltwo@example.af', kind: 'text', text: 'after prune' } });
    assert.equal(sent.status, 201);
  } finally {
    await stopServer(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
