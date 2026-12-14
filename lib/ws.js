// A WebSocket server end on node: builtins (RFC 6455), because the daemon
// takes no npm dependency. Only what the terminal stream needs: no
// extensions (no compression), no subprotocols, server side only.
//
//   server.on('upgrade', (req, socket, head) => {
//     const ws = acceptWebSocket(req, socket, head, { maxPayload });
//     if (!ws) return;             // not a WebSocket handshake: 400 sent
//     ws.on('message', (buf, isBinary) => …); ws.send(bufOrString);
//   });
//
// The shape follows the `ws` package where it matters (message/close/pong
// events, send/ping/close/terminate, readyState, bufferedAmount), so the
// caller reads the same either way.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 };

export const acceptKey = (key) => crypto.createHash('sha1').update(key + GUID).digest('base64');

/** One frame, unmasked (a server never masks). */
export function encodeFrame(opcode, payload) {
  const n = payload.length;
  let head;
  if (n < 126) {
    head = Buffer.from([0x80 | opcode, n]);
  } else if (n < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(n, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return [head, payload];
}

export class WebSocketConn extends EventEmitter {
  CONNECTING = 0;
  OPEN = 1;
  CLOSING = 2;
  CLOSED = 3;
  readyState = 1;
  #socket;
  #max;
  #buf = Buffer.alloc(0);
  #parts = []; // a fragmented message in progress
  #partsLen = 0;
  #partsOp = 0;
  #closeTimer;

  constructor(socket, { maxPayload = 1 << 20 } = {}) {
    super();
    this.#socket = socket;
    this.#max = maxPayload;
    socket.setNoDelay(true);
    socket.on('data', (d) => this.#feed(d));
    socket.on('error', () => {}); // 'close' follows
    // http's sockets are half-open: a peer that just hangs up (a closed tab,
    // a dead proxy) sends FIN and nothing else, and 'close' would never come
    socket.on('end', () => socket.destroy());
    socket.on('close', () => {
      clearTimeout(this.#closeTimer);
      if (this.readyState === this.CLOSED) return;
      this.readyState = this.CLOSED;
      this.emit('close');
    });
  }

  /** bytes handed to the kernel's queue but not yet sent: the back-pressure gauge */
  get bufferedAmount() {
    return this.#socket.writableLength;
  }

  #write(opcode, payload) {
    if (this.#socket.destroyed || !this.#socket.writable) return;
    const [head, body] = encodeFrame(opcode, payload);
    this.#socket.cork();
    this.#socket.write(head);
    if (body.length) this.#socket.write(body);
    this.#socket.uncork();
  }

  /** A string goes as text, a Buffer/Uint8Array as binary. */
  send(data) {
    if (this.readyState !== this.OPEN) return;
    if (typeof data === 'string') this.#write(OP.TEXT, Buffer.from(data, 'utf8'));
    else this.#write(OP.BINARY, Buffer.isBuffer(data) ? data : Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength));
  }

  ping() {
    if (this.readyState === this.OPEN) this.#write(OP.PING, Buffer.alloc(0));
  }

  /** The closing handshake; the socket is dropped if the peer does not answer. */
  close(code = 1000, reason = '') {
    if (this.readyState !== this.OPEN) return;
    this.readyState = this.CLOSING;
    const why = Buffer.from(String(reason), 'utf8').subarray(0, 123);
    const body = Buffer.alloc(2 + why.length);
    body.writeUInt16BE(code, 0);
    why.copy(body, 2);
    this.#write(OP.CLOSE, body);
    this.#socket.end();
    this.#closeTimer = setTimeout(() => this.#socket.destroy(), 3000);
    this.#closeTimer.unref?.();
  }

  terminate() {
    this.#socket.destroy();
  }

  #fail(code, reason) {
    this.close(code, reason);
    this.#buf = Buffer.alloc(0);
  }

  #feed(chunk) {
    if (this.readyState !== this.OPEN) return;
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    for (;;) {
      const b = this.#buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      if (b[0] & 0x70) return this.#fail(1002, 'reserved bits'); // an extension we never agreed to
      if (!(b[1] & 0x80)) return this.#fail(1002, 'unmasked frame'); // a client must mask
      let len = b[1] & 0x7f;
      let at = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(this.#max)) return this.#fail(1009, 'too big');
        len = Number(big);
        at = 10;
      }
      const control = opcode >= 8;
      if (control && (!fin || len > 125)) return this.#fail(1002, 'bad control frame');
      if (len + (control ? 0 : this.#partsLen) > this.#max) return this.#fail(1009, 'too big');
      if (b.length < at + 4 + len) return; // the rest is still on its way
      const mask = b.subarray(at, at + 4);
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) payload[i] = b[at + 4 + i] ^ mask[i & 3];
      this.#buf = b.subarray(at + 4 + len);

      if (opcode === OP.CLOSE) {
        // answer in kind and let the socket go
        if (this.readyState === this.OPEN) this.close(len >= 2 ? payload.readUInt16BE(0) : 1000);
        return;
      }
      if (opcode === OP.PING) {
        this.#write(OP.PONG, payload);
        continue;
      }
      if (opcode === OP.PONG) {
        this.emit('pong');
        continue;
      }
      if (opcode === OP.TEXT || opcode === OP.BINARY) {
        if (this.#parts.length) return this.#fail(1002, 'message inside a message');
        this.#partsOp = opcode;
      } else if (opcode === OP.CONT) {
        if (!this.#parts.length) return this.#fail(1002, 'continuation of nothing');
      } else {
        return this.#fail(1002, 'unknown opcode');
      }
      if (!fin || this.#parts.length) {
        this.#parts.push(payload);
        this.#partsLen += len;
        if (!fin) continue;
      }
      const whole = this.#parts.length ? Buffer.concat(this.#parts, this.#partsLen) : payload;
      this.#parts = [];
      this.#partsLen = 0;
      this.emit('message', whole, this.#partsOp === OP.BINARY);
      if (this.readyState !== this.OPEN) return;
    }
  }
}

/** Answer an HTTP upgrade. Returns the connection, or null after refusing
 *  (400/426) a request that is not a WebSocket handshake. */
export function acceptWebSocket(req, socket, head, opts) {
  const key = req.headers['sec-websocket-key'];
  const refuse = (status, extra = '') => {
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${extra}Content-Length: 0\r\n\r\n`);
    return null;
  };
  if (req.method !== 'GET' || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || typeof key !== 'string' || Buffer.from(key, 'base64').length !== 16) {
    return refuse('400 Bad Request');
  }
  if (req.headers['sec-websocket-version'] !== '13') return refuse('426 Upgrade Required', 'Sec-WebSocket-Version: 13\r\n');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  const ws = new WebSocketConn(socket, opts);
  if (head?.length) socket.unshift(head);
  return ws;
}
