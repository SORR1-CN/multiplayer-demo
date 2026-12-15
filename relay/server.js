// Opaque encrypted relay for 联机小方块. Zero dependencies.
// Clients connect to /ws?room=<topicId>&id=<playerId> where topicId is
// derived from the room password in the browser. Payloads are AES-GCM
// ciphertext (base64 in `d`); the server cannot read game state and never
// sees the password. It only forwards frames inside a room and keeps the
// latest retained state/star frame per player for late joiners.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Game page served same-origin so an frp tunnel only has to expose this
// one port: page + WebSocket share the tunnel address (https via the
// tunnel's auto-HTTPS gives the secure context WebCrypto needs).
let pageHtml = null;
try { pageHtml = fs.readFileSync(path.join(__dirname, 'index.html')); } catch {}

const PORT = process.env.PORT || 8792;
const MAX_PER_ROOM = 16;
const MAX_MSG = 8192;

const rooms = new Map(); // room -> { conns: Map<id, Conn>, retained: Map<key, frame> }

function getRoom(code) {
  if (!rooms.has(code)) rooms.set(code, { conns: new Map(), retained: new Map() });
  return rooms.get(code);
}

// ---------- WebSocket framing (RFC 6455, text messages) ----------
function acceptKey(key) {
  return crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
}
function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode; header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode; header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

class Conn {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.alive = true;
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => this.onClose && this.onClose());
    socket.on('error', () => { try { socket.destroy(); } catch {} });
  }
  send(obj) {
    if (!this.alive) return;
    try { this.socket.write(encodeFrame(1, JSON.stringify(obj))); } catch {}
  }
  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_MSG * 4) { this.close(); return; }
    for (;;) {
      const frame = this.tryParseFrame();
      if (!frame) return;
      const { fin, opcode, payload } = frame;
      if (opcode === 8) { this.close(); return; }
      if (opcode === 9) { try { this.socket.write(encodeFrame(10, payload)); } catch {} continue; }
      if (opcode === 10) continue;
      if (opcode === 1 || opcode === 0) {
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          if (text.length > MAX_MSG) continue;
          if (this.onMessage) {
            try { this.onMessage(JSON.parse(text)); } catch {}
          }
        }
      }
    }
  }
  tryParseFrame() {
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
      len = Number(buf.readBigUInt64BE(offset)); offset += 8;
    }
    let mask = null;
    if (masked) {
      if (buf.length < offset + 4) return null;
      mask = buf.slice(offset, offset + 4); offset += 4;
    }
    if (buf.length < offset + len) return null;
    let payload = buf.slice(offset, offset + len);
    if (mask) {
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    this.buffer = buf.slice(offset + len);
    return { fin, opcode, payload };
  }
  close() {
    if (!this.alive) return;
    this.alive = false;
    try { this.socket.write(encodeFrame(8, Buffer.alloc(0))); } catch {}
    try { this.socket.end(); } catch {}
    if (this.onClose) this.onClose();
  }
}

// ---------- HTTP ----------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/healthz') {
    let conns = 0;
    for (const r of rooms.values()) conns += r.conns.size;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, conns }));
    return;
  }
  if ((url.pathname === '/' || url.pathname === '/index.html') && pageHtml) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(pageHtml);
    return;
  }
  if (url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('mp-relay ok');
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  const key = req.headers['sec-websocket-key'];
  const roomCode = url.searchParams.get('room') || '';
  const id = url.searchParams.get('id') || '';
  if (url.pathname !== '/ws' || !key ||
      !/^[A-Za-z0-9-]{4,80}$/.test(roomCode) ||
      !/^[A-Za-z0-9-]{4,32}$/.test(id)) {
    socket.destroy();
    return;
  }
  const room = getRoom(roomCode);
  if (room.conns.size >= MAX_PER_ROOM && !room.conns.has(id)) {
    socket.destroy();
    return;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
  );
  const old = room.conns.get(id);
  if (old) old.close();
  const conn = new Conn(socket);
  room.conns.set(id, conn);

  const broadcast = (obj, exceptId) => {
    for (const [cid, c] of room.conns) {
      if (cid !== exceptId) c.send(obj);
    }
  };

  conn.send({ t: 'welcome', id, peers: room.conns.size });
  for (const frame of room.retained.values()) conn.send(frame);
  console.log(`[join] room=${roomCode.slice(0, 8)}… id=${id} conns=${room.conns.size}`);

  conn.onMessage = (msg) => {
    if (!msg || typeof msg.t !== 'string') return;
    if (msg.t === 'ping') {
      conn.send({ t: 'pong', ts: msg.ts });
      return;
    }
    if (!['state', 'pos', 'star'].includes(msg.t) || typeof msg.d !== 'string') return;
    const frame = { t: msg.t, from: id, d: msg.d };
    if (msg.t === 'state') room.retained.set('state:' + id, frame);
    if (msg.t === 'star') room.retained.set('star', frame);
    broadcast(frame, id);
  };

  let closed = false;
  conn.onClose = () => {
    if (closed) return;
    closed = true;
    if (room.conns.get(id) === conn) room.conns.delete(id);
    room.retained.delete('state:' + id);
    broadcast({ t: 'leave', from: id }, id);
    console.log(`[leave] room=${roomCode.slice(0, 8)}… id=${id} conns=${room.conns.size}`);
    if (room.conns.size === 0) rooms.delete(roomCode);
  };
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`mp-relay listening on :${PORT}`);
});
