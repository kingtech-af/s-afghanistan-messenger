'use strict';
/**
 * Minimal RFC 6455 WebSocket server, hand-rolled on node:http upgrade +
 * node:crypto so the whole app needs ZERO npm dependencies.
 * Supports: text frames (incl. fragmentation), ping/pong, close,
 * client masking (required by RFC), payloads up to MAX_PAYLOAD.
 */
const crypto = require('node:crypto');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 256 * 1024; // WebRTC SDP offers are ~2-10 KB

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class WSConnection {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentBytes = 0;
    this.closed = false;
    this.lastRx = Date.now(); // any inbound frame/pong (heartbeat reaping)
    this.lastPong = this.lastRx;
    this.onMessage = null; // (string) => void
    this.onClose = null;
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', () => this._cleanup());
    socket.on('close', () => this._cleanup());
    socket.setNoDelay(true);
  }

  send(obj) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
      return true;
    } catch { return false; }
  }

  ping() {
    if (!this.closed && !this.socket.destroyed) {
      try { this.socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch { /* ignore */ }
    }
  }

  close(code = 1000) {
    if (this.closed) return;
    try {
      const p = Buffer.alloc(2); p.writeUInt16BE(code, 0);
      this.socket.write(encodeFrame(0x8, p));
      this.socket.end();
    } catch { /* ignore */ }
    this._cleanup();
  }

  _cleanup() {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) this.onClose();
  }

  _fail(code) { this.close(code); this.socket.destroy(); }

  _onData(chunk) {
    this.lastRx = Date.now();
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const frame = this._parseFrame();
      if (!frame) return; // need more bytes (or connection failed)
      if (!this._handleFrame(frame)) return;
    }
  }

  _parseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset); offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset); offset += 8;
      if (big > BigInt(MAX_PAYLOAD)) { this._fail(1009); return null; }
      len = Number(big);
    }
    if (len > MAX_PAYLOAD) { this._fail(1009); return null; }
    if (!masked) { this._fail(1002); return null; } // RFC: clients MUST mask
    if (buf.length < offset + 4 + len) return null;
    const mask = buf.subarray(offset, offset + 4); offset += 4;
    const payload = Buffer.from(buf.subarray(offset, offset + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    this.buffer = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }

  _handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case 0x8: // close
        this.close(1000);
        return false;
      case 0x9: // ping -> pong
        if (!this.socket.destroyed) {
          try { this.socket.write(encodeFrame(0xa, payload)); } catch { /* ignore */ }
        }
        return true;
      case 0xa: // pong: liveness only
        this.lastPong = Date.now();
        return true;
      case 0x1: // text
      case 0x2: // binary (treated as text; app speaks JSON)
      case 0x0: { // continuation
        this.fragments.push(payload);
        this.fragmentBytes += payload.length;
        if (this.fragmentBytes > MAX_PAYLOAD) { this._fail(1009); return false; }
        if (fin) {
          const full = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = []; this.fragmentBytes = 0;
          if (this.onMessage) {
            try { this.onMessage(full); } catch (e) { console.error('[ws] handler error', e); }
          }
        }
        return true;
      }
      default:
        this._fail(1002);
        return false;
    }
  }
}

/** Perform the upgrade handshake. Returns WSConnection or null (response already sent). */
function handleUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  return new WSConnection(socket);
}

module.exports = { handleUpgrade, WSConnection, MAX_PAYLOAD };
