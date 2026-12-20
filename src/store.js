'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

/**
 * Tiny JSON-file store with atomic writes (write temp file, fsync, rename).
 * Zero dependencies and trivial to back up (copy one file).
 * LIMIT: single-process only, and the file must live on a persistent disk
 * to survive restarts (see README "Free-tier limits").
 */
class Store {
  constructor(file) {
    this.file = file;
    this.data = { users: [], messages: [], blocks: [], sessions: [] };
    this._queue = Promise.resolve();
  }

  load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      for (const k of ['users', 'messages', 'blocks', 'sessions']) {
        if (!Array.isArray(parsed[k])) throw new Error(`bad shape: ${k}`);
      }
      this.data = parsed;
    } catch (err) {
      if (err.code === 'ENOENT') return; // first boot
      // Never silently wipe accounts: keep the corrupt file for recovery.
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try { fs.renameSync(this.file, backup); } catch { /* ignore */ }
      console.error(`[store] data file unreadable (${err.message}); moved to ${backup}, starting empty`);
    }
  }

  /** Persist current state; calls are serialized so writes never interleave. */
  save() {
    const snapshot = JSON.stringify(this.data);
    this._queue = this._queue.then(async () => {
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
    });
    return this._queue;
  }

  async flush() { await this._queue; }
}

module.exports = { Store };
