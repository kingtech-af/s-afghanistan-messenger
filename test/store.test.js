'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');

// Fake Upstash REST with a hard 1MB per-request cap (real free tier: 10MB).
function fakeUpstash(kv, failNext = { n: 0 }) {
  return async (url, opts) => {
    if (opts.body.length > 1024 * 1024) {
      return { ok: false, status: 412, json: async () => ({ error: 'max request size exceeded' }) };
    }
    if (failNext.n > 0) { failNext.n--; throw new Error('network down'); }
    const cmd = JSON.parse(opts.body);
    let result = null;
    if (cmd[0] === 'GET') result = kv.has(cmd[1]) ? kv.get(cmd[1]) : null;
    if (cmd[0] === 'SET') { kv.set(cmd[1], cmd[2]); result = 'OK'; }
    if (cmd[0] === 'DEL') result = kv.delete(cmd[1]) ? 1 : 0;
    return { ok: true, status: 200, json: async () => ({ result }) };
  };
}

function tmpFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's-store-')), 'db.json');
}
const opts = (kv, failNext) => ({
  upstashUrl: 'http://upstash.test', upstashToken: 't', fetchImpl: fakeUpstash(kv, failNext),
});

test('store: >2MB snapshot (videos) saves in chunks and reloads', async () => {
  const kv = new Map();
  const st = new Store(tmpFile(), opts(kv));
  await st.init();
  st.data.users.push({ email: 'a@example.af', displayName: 'A' });
  // ~2.4MB of base64 media, like a stored video message.
  st.data.messages.push({ id: 'm1', kind: 'video', mediaBase64: 'A'.repeat(2_400_000) });
  await st.save();
  const st2 = new Store(tmpFile(), opts(kv));
  assert.equal(await st2.init(), 'remote');
  assert.equal(st2.data.users[0].email, 'a@example.af');
  assert.equal(st2.data.messages[0].mediaBase64.length, 2_400_000);
});

test('store: one failed save does not poison later saves', async () => {
  const kv = new Map();
  const failNext = { n: 0 };
  const st = new Store(tmpFile(), opts(kv, failNext));
  await st.init();
  failNext.n = 99; // remote down: save must NOT reject (messages keep working)...
  st.data.users.push({ email: 'b@example.af', displayName: 'B' });
  await st.save(); assert.ok(st.lastSaveError);
  failNext.n = 0; // ...but the next save after recovery must succeed.
  await st.save();
  const st2 = new Store(tmpFile(), opts(kv));
  await st2.init();
  assert.equal(st2.data.users[0].email, 'b@example.af');
});

test('store: legacy single-key snapshot still loads', async () => {
  const kv = new Map();
  kv.set('s-messenger:db', JSON.stringify({
    users: [{ email: 'old@example.af', displayName: 'Old' }],
    messages: [], blocks: [], sessions: [], groups: [],
  }));
  const st = new Store(tmpFile(), opts(kv));
  assert.equal(await st.init(), 'remote');
  assert.equal(st.data.users[0].email, 'old@example.af');
  await st.save(); // migrates to chunked format
  assert.ok(kv.has('s-messenger:db:meta'));
});

test('store: Upstash 403 at init starts degraded from local file, never overwrites remote', async () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({
    users: [{ email: 'local@example.af', displayName: 'Local' }],
    messages: [], blocks: [], sessions: [], groups: [],
  }));
  const commands = [];
  const fetch403 = async (url, opts) => {
    commands.push(JSON.parse(opts.body)[0]);
    return { ok: false, status: 403, json: async () => ({ error: 'forbidden' }) };
  };
  const st = new Store(file, {
    upstashUrl: 'http://upstash.test', upstashToken: 't', fetchImpl: fetch403,
  });
  // Must resolve (server starts), not reject/exit.
  assert.equal(await st.init(), 'remote-degraded');
  assert.equal(st.remoteDegraded, true);
  assert.match(st.initError, /403/);
  assert.equal(st.data.users[0].email, 'local@example.af'); // local fallback
  st.data.users.push({ email: 'new@example.af', displayName: 'New' });
  await st.save(); // must resolve and persist locally only
  assert.ok(!commands.includes('SET'), 'remote writes blocked: unread DB not overwritten');
  assert.match(fs.readFileSync(file, 'utf8'), /new@example\.af/);
});

test('store: 403 reading chunk manifest is not treated as empty DB (no seed overwrite)', async () => {
  const commands = [];
  const fetchMeta403 = async (url, opts) => {
    const cmd = JSON.parse(opts.body);
    commands.push(cmd);
    if (cmd[0] === 'GET' && String(cmd[1]).endsWith(':meta')) {
      return { ok: false, status: 403, json: async () => ({ error: 'forbidden' }) };
    }
    return { ok: true, status: 200, json: async () => ({ result: null }) };
  };
  const st = new Store(tmpFile(), {
    upstashUrl: 'http://upstash.test', upstashToken: 't', fetchImpl: fetchMeta403,
  });
  assert.equal(await st.init(), 'remote-degraded');
  assert.ok(!commands.some((c) => c[0] === 'SET'), 'no seed write over unread remote DB');
});

test('store: unchanged snapshot is not re-uploaded (free-tier bandwidth)', async () => {
  const kv = new Map();
  const st = new Store(tmpFile(), opts(kv));
  await st.init(); // seeds remote (1 write)
  const writesAfterInit = st.remoteWrites;
  await st.save(); // no change -> skipped
  await st.save();
  assert.equal(st.remoteWrites, writesAfterInit);
  assert.ok(st.skippedSaves >= 1);
  assert.ok(st.lastSnapshotBytes > 0);
  st.data.users.push({ email: 'c@example.af', displayName: 'C' });
  await st.save(); // real change -> uploads again
  assert.equal(st.remoteWrites, writesAfterInit + 1);
});
