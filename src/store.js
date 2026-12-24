'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

/**
 * Tiny JSON store with atomic file writes (write temp file, fsync, rename).
 * Zero dependencies and trivial to back up (copy one file).
 *
 * Optional free external persistence (for hosts with an ephemeral disk,
 * e.g. Render free): if UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
 * are set, the whole DB snapshot is also stored as one JSON string in
 * Upstash Redis via its REST API (POST ["GET",key] / ["SET",key,value],
 * Bearer-token auth — plain fetch, still zero dependencies). On boot the
 * remote snapshot wins; if the key is empty, the local file (if any) seeds
 * it. The local file is still written as a same-session cache/backup.
 * If only one of the two env vars is set, remote mode stays OFF and a
 * warning is logged — it never silently half-configures.
 *
 * LIMITS: single-process only (no locking between replicas). The whole DB
 * (incl. base64 media) is rewritten on every save — fine at small scale,
 * not a real database. See README.
 *
 * v2.26 fix: Upstash free tier rejects any single request over 10 MB.
 * Once stored videos/photos pushed the one-value snapshot past that, EVERY
 * save failed with HTTP 500 ("Internal server error" on voice AND text).
 * The snapshot is now split into <1 MB chunks under generation keys
 * (`<key>:g<gen>:<i>`) with a small manifest at `<key>:meta` written last,
 * so a torn write never replaces the last good snapshot. Legacy single-key
 * snapshots still load. Saves are also coalesced and one failed save no
 * longer poisons the queue for every later save.
 */

const CHUNK_CHARS = 900 * 1024; // safely under Upstash request limits

const KEYS = ['users', 'messages', 'blocks', 'sessions', 'groups'];

function emptyData() {
  return { users: [], messages: [], blocks: [], sessions: [], groups: [] };
}

const emailPrefix = (email) => String(email || '').split('@')[0] || '';

/**
 * Normalize a parsed snapshot to the current shape, backward-compatibly:
 * old db.json files (no `groups`, users without displayName/online/lastSeen,
 * messages without kind/groupId/readBy/...) load fine with defaults filled.
 * Throws only on a genuinely corrupt shape (a known key that is not an array).
 */
function normalizeData(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('bad shape: root is not an object');
  }
  const data = emptyData();
  for (const k of KEYS) {
    if (parsed[k] === undefined) continue; // missing key = old file, default []
    if (!Array.isArray(parsed[k])) throw new Error(`bad shape: ${k}`);
    data[k] = parsed[k];
  }
  for (const u of data.users) {
    if (!u || typeof u !== 'object') continue;
    if (typeof u.displayName !== 'string' || !u.displayName.trim()) {
      u.displayName = emailPrefix(u.email);
    }
    u.online = false; // presence is live-only; nobody is online at boot
    if (typeof u.lastSeen !== 'number') {
      u.lastSeen = typeof u.createdAt === 'number' ? u.createdAt : null;
    }
    if (typeof u.province !== 'string') u.province = '';
    // Accounts created before email verification existed are verified.
    if (typeof u.emailVerified !== 'boolean') u.emailVerified = true;
    if (!u.verification || typeof u.verification !== 'object' || Array.isArray(u.verification)) {
      u.verification = null;
    }
  }
  for (const m of data.messages) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.kind !== 'string') m.kind = 'text';
    if (m.toEmail === undefined) m.toEmail = null;
    if (m.groupId === undefined) m.groupId = null;
    if (typeof m.text !== 'string') m.text = '';
    if (m.mediaBase64 === undefined) m.mediaBase64 = null;
    if (m.mediaMime === undefined) m.mediaMime = null;
    if (m.durationSec === undefined) m.durationSec = null;
    if (!Array.isArray(m.readBy)) m.readBy = [];
    if (typeof m.deleted !== 'boolean') m.deleted = false;
  }
  for (const g of data.groups) {
    if (!g || typeof g !== 'object') continue;
    if (!Array.isArray(g.members)) {
      g.members = Array.isArray(g.memberEmails) ? [...g.memberEmails] : [];
    }
    if (typeof g.adminEmail !== 'string' || !g.adminEmail) {
      g.adminEmail = g.members[0] || null;
    }
    if (!g.memberSince || typeof g.memberSince !== 'object' || Array.isArray(g.memberSince)) {
      g.memberSince = {};
    }
    if (typeof g.name !== 'string') g.name = '';
    if (typeof g.createdAt !== 'number') g.createdAt = 0;
  }
  return data;
}

class Store {
  /**
   * @param {string} file local JSON file path
   * @param {object} [opts] overrides for tests: {upstashUrl, upstashToken, upstashKey, fetchImpl}
   */
  constructor(file, opts = {}) {
    this.file = file;
    this.data = emptyData();
    this._queue = Promise.resolve();
    this.lastSaveOkAt = null;
    this.lastSaveError = null;
    this.initError = null; // remote boot-load failure (e.g. Upstash HTTP 403)
    this.remoteDegraded = false; // serving from local file; remote unread
    this._remoteWritesBlocked = false;
    this._retryTimer = null;
    // Free-tier monitoring/dedupe (2026-12-24): identical snapshots are
    // not re-uploaded; /health exposes size + write counts so bandwidth
    // burn is visible before the Upstash quota stops the app again.
    this._lastSnapshotHash = null;
    this.lastSnapshotBytes = null;
    this.remoteWrites = 0;
    this.skippedSaves = 0;

    const url = opts.upstashUrl ?? process.env.UPSTASH_REDIS_REST_URL ?? '';
    const token = opts.upstashToken ?? process.env.UPSTASH_REDIS_REST_TOKEN ?? '';
    this.remoteUrl = String(url).replace(/\/+$/, '');
    this.remoteToken = String(token);
    this.remoteKey = opts.upstashKey || process.env.UPSTASH_REDIS_KEY || 's-messenger:db';
    this._fetch = opts.fetchImpl || globalThis.fetch;
    /* Optional at-rest encryption of the DB snapshot (local file AND the
     * Upstash value), so a leaked Redis token or disk copy does not expose
     * password hashes, sessions and message text. Set DB_ENCRYPTION_KEY to
     * 32 bytes as hex (64 chars) or base64. Plaintext snapshots written
     * before the key was set still load; new writes are encrypted. */
    const rawKey = opts.encryptionKey ?? process.env.DB_ENCRYPTION_KEY ?? '';
    this._encKey = null;
    if (rawKey) {
      const buf = /^[0-9a-fA-F]{64}$/.test(String(rawKey).trim())
        ? Buffer.from(String(rawKey).trim(), 'hex')
        : Buffer.from(String(rawKey).trim(), 'base64');
      if (buf.length !== 32) throw new Error('DB_ENCRYPTION_KEY must be 32 bytes (hex or base64)');
      this._encKey = buf;
    }
    this.remoteEnabled = Boolean(this.remoteUrl && this.remoteToken);
    if (Boolean(this.remoteUrl) !== Boolean(this.remoteToken)) {
      console.error(
        '[store] WARNING: only one of UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN ' +
        'is set — remote persistence is OFF, using local file only.'
      );
    }
  }

  _encryptSnapshot(plain) {
    if (!this._encKey) return plain;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this._encKey, iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return 'enc:v1:' + Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
  }

  _decryptSnapshot(stored) {
    if (typeof stored === 'string' && stored.startsWith('gz:v1:')) {
      return zlib.gunzipSync(Buffer.from(stored.slice(6), 'base64')).toString('utf8');
    }
    if (typeof stored !== 'string' || !stored.startsWith('enc:v1:')) return stored;
    if (!this._encKey) throw new Error('DB snapshot is encrypted but DB_ENCRYPTION_KEY is not set');
    const buf = Buffer.from(stored.slice('enc:v1:'.length), 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this._encKey, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
  }

  /** Load local file (sync). Missing file = first boot. Corrupt file is moved aside, never wiped. */
  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      this.data = normalizeData(JSON.parse(this._decryptSnapshot(raw)));
    } catch (err) {
      if (err.code === 'ENOENT') return; // first boot
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try { fs.renameSync(this.file, backup); } catch { /* ignore */ }
      console.error(`[store] data file unreadable (${err.message}); moved to ${backup}, starting empty`);
      this.data = emptyData();
    }
  }

  /**
   * Boot load. File mode: sync load. Remote mode: fetch the snapshot from
   * Upstash; an empty key seeds from the local file and pushes it up.
   * If Upstash fails (e.g. HTTP 403 quota/token), init still RESOLVES in
   * degraded mode ('remote-degraded'): the server starts and serves from
   * the local file/memory instead of exiting, but remote WRITES stay
   * blocked — the unread remote DB must never be overwritten by a
   * possibly-empty local snapshot. Fix Upstash, then restart/redeploy to
   * reload the remote DB and resume remote saves. /health exposes
   * initError/remoteDegraded so the cause is visible without logs.
   */
  /** Read a chunked snapshot via its manifest key; null if none/corrupt. */
  async _readChunked(metaKey) {
    const rawMeta = await this._remoteCommand(['GET', metaKey]);
    if (!rawMeta) return null;
    let meta;
    try { meta = JSON.parse(rawMeta); } catch { return null; }
    if (!meta || meta.v !== 2 || !meta.gen || !Number.isInteger(meta.chunks)) return null;
    const parts = [];
    for (let i = 0; i < meta.chunks; i++) {
      const part = await this._remoteCommand(['GET', `${this.remoteKey}:g${meta.gen}:${i}`]);
      if (typeof part !== 'string') return null; // torn/corrupt: caller falls back
      parts.push(part);
    }
    const snapshot = parts.join('');
    if (meta.len && snapshot.length !== meta.len) return null;
    this._remoteGen = meta.gen;
    this._remoteChunks = meta.chunks;
    return snapshot;
  }

  /** Write snapshot in chunks; manifest last so readers never see a torn DB. */
  async _writeChunked(snapshot) {
    const gen = `${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
    const chunks = Math.max(1, Math.ceil(snapshot.length / CHUNK_CHARS));
    for (let i = 0; i < chunks; i++) {
      await this._remoteCommand(['SET', `${this.remoteKey}:g${gen}:${i}`,
        snapshot.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS)]);
    }
    const meta = JSON.stringify({ v: 2, gen, chunks, len: snapshot.length });
    await this._remoteCommand(['SET', `${this.remoteKey}:meta`, meta]);
    // Backup manifest points at the same chunks (best-effort).
    await this._remoteCommand(['SET', `${this.remoteKey}:backup:meta`, meta])
      .catch((err) => console.error(`[store] backup write failed: ${err.message}`));
    if (!this._legacyCleaned) {
      this._legacyCleaned = true;
      // Free the old single-value + backup copies (2x DB size) now that a
      // chunked snapshot + backup manifest exist; storage quota matters.
      this._remoteCommand(['DEL', this.remoteKey]).catch(() => {});
      this._remoteCommand(['DEL', `${this.remoteKey}:backup`]).catch(() => {});
    }
    const prevGen = this._remoteGen;
    const prevChunks = this._remoteChunks || 0;
    this._remoteGen = gen;
    this._remoteChunks = chunks;
    if (prevGen && prevGen !== gen) {
      for (let i = 0; i < prevChunks; i++) {
        this._remoteCommand(['DEL', `${this.remoteKey}:g${prevGen}:${i}`]).catch(() => {});
      }
    }
  }

  async init() {
    if (!this.remoteEnabled) {
      this.load();
      return 'file';
    }
    try {
      return await this._initRemote();
    } catch (err) {
      // Upstash down/forbidden (403 quota or bad token, network, corrupt
      // or undecryptable snapshot): NEVER take the whole server down.
      // Serve from the local file, and block remote writes so this
      // possibly-empty local state cannot overwrite the real remote DB
      // if writes would succeed while reads do not.
      this.remoteDegraded = true;
      this._remoteWritesBlocked = true;
      this.initError = String((err && err.message) || err).slice(0, 200);
      this.lastSaveError = this.initError;
      console.error('[store] remote init failed; starting DEGRADED from local ' +
        `file, remote writes blocked until restart: ${this.initError}`);
      this.load();
      return 'remote-degraded';
    }
  }

  async _initRemote() {
    // Remote read errors PROPAGATE (no .catch(() => null)): treating a
    // 403 as "empty DB" would seed/overwrite the real snapshot.
    let snapshot = await this._readChunked(`${this.remoteKey}:meta`);
    if (snapshot === null) {
      // Legacy single-value snapshot (pre-v2.26).
      const result = await this._remoteCommand(['GET', this.remoteKey]);
      if (typeof result === 'string' && result) snapshot = result;
      else if (result && typeof result === 'object') snapshot = JSON.stringify(result);
    }
    if (snapshot === null) {
      // Main snapshot empty: restore the boot backup before seeding anything.
      // (An empty seed once wiped real accounts when persistence was first
      // connected after the ephemeral local disk had already been lost.)
      let backup = await this._readChunked(`${this.remoteKey}:backup:meta`);
      if (backup === null) {
        const legacy = await this._remoteCommand(['GET', `${this.remoteKey}:backup`]);
        if (typeof legacy === 'string' && legacy) backup = legacy;
      }
      if (backup !== null) {
        this.data = normalizeData(JSON.parse(this._decryptSnapshot(backup)));
        if (this.data.users.length > 0) {
          console.error('[store] main DB empty; restored boot backup ' +
            `(${this.data.users.length} users)`);
          await this.save(); // rewrite main snapshot from the backup
          return 'remote-backup-restored';
        }
      }
      this.load(); // seed from local file if present (usually empty on Render)
      await this.save();
      return 'remote-seeded';
    }
    this.data = normalizeData(JSON.parse(this._decryptSnapshot(snapshot)));
    return 'remote';
  }

  async _remoteCommand(command) {
    if (typeof this._fetch !== 'function') throw new Error('fetch unavailable (Node >= 18 required)');
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this._fetch(this.remoteUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.remoteToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(command),
          signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
            ? AbortSignal.timeout(15000)
            : undefined,
        });
        if (!res.ok) {
          const err = new Error(`Upstash REST ${command[0]} failed: HTTP ${res.status}`);
          err.status = res.status;
          throw err;
        }
        const json = await res.json();
        if (json && json.error) throw new Error(`Upstash REST ${command[0]} error: ${json.error}`);
        return json ? json.result : null;
      } catch (err) {
        lastErr = err;
        // Retry transient network/5xx failures; a 4xx (auth, too-large)
        // will not fix itself.
        if (err.status && err.status < 500) throw err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  async _writeFile(snapshot) {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    const fh = await fsp.open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(snapshot);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fsp.rename(tmp, this.file); // atomic on same filesystem
  }

  /**
   * Persist current state; calls are serialized so writes never interleave.
   * Remote mode: a failed Upstash write never rejects (user actions keep
   * working from memory + local file, background retry); in degraded
   * boot mode remote writes are blocked entirely (see init). File mode:
   * file write failure rejects (previous behaviour).
   */
  save() {
    // Coalesce: a save already queued (not yet writing) will snapshot the
    // latest data when it starts, so callers can share its promise. This
    // stops presence/read-receipt saves from each uploading the whole DB.
    if (this._queuedSave) return this._queuedSave;
    const run = this._queue.then(async () => {
      this._queuedSave = null; // writing now; a new save queues behind us
      const plain = this._encryptSnapshot(JSON.stringify(this.data));
      const hash = crypto.createHash('sha256').update(plain).digest('hex');
      if (!this._encKey && hash === this._lastSnapshotHash && this.lastSaveOkAt) {
        this.skippedSaves++; // nothing changed: do not re-upload whole DB
        return;
      }
      // Gzip shrinks text-heavy snapshots (less Upstash bandwidth/quota).
      const snapshot = this._encKey ? plain
        : 'gz:v1:' + zlib.gzipSync(Buffer.from(plain, 'utf8')).toString('base64');
      if (this.remoteEnabled) {
        if (this._remoteWritesBlocked) {
          // Degraded boot: remote DB was never read, so writing this
          // local snapshot could overwrite real accounts/messages.
          // Persist locally only until a restart loads remote cleanly.
          this.lastSaveError = this.initError || 'remote writes blocked (degraded boot)';
        } else try {
          await this._writeChunked(snapshot);
          this._lastSnapshotHash = hash;
          this.lastSnapshotBytes = snapshot.length;
          this.remoteWrites++;
          this.lastSaveOkAt = Date.now();
          this.lastSaveError = null;
        } catch (err) {
          // NEVER fail user actions (messages/login) because remote
          // persistence is down/quota-exhausted: keep serving from memory
          // + local file and retry in the background (throttled).
          this.lastSaveError = String(err && err.message || err).slice(0, 200);
          console.error(`[store] remote save failed (serving from memory, will retry): ${this.lastSaveError}`);
          if (!this._retryTimer) {
            this._retryTimer = setTimeout(() => {
              this._retryTimer = null;
              this.save().catch(() => {});
            }, 60000);
            if (this._retryTimer.unref) this._retryTimer.unref();
          }
        }
        await this._writeFile(plain).catch((err) =>
          console.error(`[store] local cache write failed: ${err.message}`));
      } else {
        await this._writeFile(plain);
        this._lastSnapshotHash = hash;
        this.lastSnapshotBytes = plain.length;
        this.lastSaveOkAt = Date.now();
        this.lastSaveError = null;
      }
    });
    this._queuedSave = run;
    // One failed save must not poison the queue: later saves still run.
    this._queue = run.catch(() => {});
    return run;
  }

  async flush() { await this._queue; }
}

module.exports = { Store, normalizeData, emptyData };
