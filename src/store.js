'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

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
 * LIMITS: single-process only (no locking between replicas). The snapshot
 * is one Redis value, so the whole DB (incl. base64 media) is rewritten on
 * every save — fine at small scale, not a real database. See README.
 */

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
   * Rejects if remote mode is configured but unreachable/unreadable, so the
   * server fails closed instead of overwriting the remote DB with an
   * empty local one. Returns 'file' | 'remote' | 'remote-seeded'.
   */
  async init() {
    if (!this.remoteEnabled) {
      this.load();
      return 'file';
    }
    const result = await this._remoteCommand(['GET', this.remoteKey]);
    if (result === null || result === undefined) {
      // Main key empty: restore the boot backup before seeding anything.
      // (An empty seed once wiped real accounts when persistence was first
      // connected after the ephemeral local disk had already been lost.)
      const backup = await this._remoteCommand(['GET', `${this.remoteKey}:backup`])
        .catch(() => null);
      if (backup !== null && backup !== undefined) {
        const parsedBackup = typeof backup === 'string'
          ? JSON.parse(this._decryptSnapshot(backup)) : backup;
        this.data = normalizeData(parsedBackup);
        if (this.data.users.length > 0) {
          console.error('[store] main DB key empty; restored boot backup ' +
            `(${this.data.users.length} users)`);
          await this.save(); // rewrite main key from the backup
          return 'remote-backup-restored';
        }
      }
      this.load(); // seed from local file if present (usually empty on Render)
      await this.save();
      return 'remote-seeded';
    }
    const parsed = typeof result === 'string' ? JSON.parse(this._decryptSnapshot(result)) : result;
    this.data = normalizeData(parsed);
    if (this.data.users.length > 0) {
      // Refresh the boot backup (best-effort) so a later empty/corrupt main
      // key can never silently wipe accounts and sessions again.
      const snapshot = this._encryptSnapshot(JSON.stringify(this.data));
      this._remoteCommand(['SET', `${this.remoteKey}:backup`, snapshot])
        .catch((err) => console.error(`[store] backup write failed: ${err.message}`));
    }
    return 'remote';
  }

  async _remoteCommand(command) {
    if (typeof this._fetch !== 'function') throw new Error('fetch unavailable (Node >= 18 required)');
    const res = await this._fetch(this.remoteUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.remoteToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(command),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
        ? AbortSignal.timeout(10000)
        : undefined,
    });
    if (!res.ok) throw new Error(`Upstash REST ${command[0]} failed: HTTP ${res.status}`);
    const json = await res.json();
    if (json && json.error) throw new Error(`Upstash REST ${command[0]} error: ${json.error}`);
    return json ? json.result : null;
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
   * Remote mode: the Upstash SET is authoritative and its failure rejects;
   * the local file write is then best-effort cache. File mode: file write
   * failure rejects (previous behaviour).
   */
  save() {
    const snapshot = this._encryptSnapshot(JSON.stringify(this.data));
    this._queue = this._queue.then(async () => {
      if (this.remoteEnabled) {
        await this._remoteCommand(['SET', this.remoteKey, snapshot]);
        await this._writeFile(snapshot).catch((err) =>
          console.error(`[store] local cache write failed (remote OK): ${err.message}`));
      } else {
        await this._writeFile(snapshot);
      }
    });
    return this._queue;
  }

  async flush() { await this._queue; }
}

module.exports = { Store, normalizeData, emptyData };
