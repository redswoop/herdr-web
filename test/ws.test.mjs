// lib/ws.js against a real client (the `ws` package, a dev dependency): the
// handshake, both payload kinds at every length encoding, fragments, the
// heartbeat, the size cap and both ways of closing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import WebSocket from 'ws';
import { acceptKey, acceptWebSocket } from '../lib/ws.js';

async function serve(onConn, opts = { maxPayload: 1 << 20 }) {
  const server = http.createServer((_, res) => res.end('http'));
  server.on('upgrade', (req, socket, head) => {
    const ws = acceptWebSocket(req, socket, head, opts);
    if (ws) onConn(ws, req);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `ws://127.0.0.1:${server.address().port}/`, port: server.address().port, close: () => server.close() };
}

test('the accept key is the RFC 6455 one', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('text and binary round trip at every length encoding', async () => {
  const s = await serve((ws) => ws.on('message', (data, isBinary) => ws.send(isBinary ? data : data.toString('utf8'))));
  const c = new WebSocket(s.url);
  await once(c, 'open');
  for (const n of [0, 1, 125, 126, 65535, 65536, 300_000]) {
    const bin = Buffer.alloc(n, 0xab);
    c.send(bin);
    const [got, isBinary] = await once(c, 'message');
    assert.equal(isBinary, true);
    assert.equal(Buffer.compare(got, bin), 0, `binary ${n}`);
  }
  c.send('héllo ⎇ 👋');
  const [txt, isBinary] = await once(c, 'message');
  assert.equal(isBinary, false);
  assert.equal(txt.toString(), 'héllo ⎇ 👋');
  c.close();
  await once(c, 'close');
  s.close();
});

test('a fragmented message arrives whole, with a ping answered in the middle', async () => {
  const got = [];
  const s = await serve((ws) => ws.on('message', (d, bin) => got.push([d.toString(), bin])));
  const c = new WebSocket(s.url);
  await once(c, 'open');
  c.send('one ', { fin: false });
  c.ping('mid');
  const [pong] = await once(c, 'pong');
  assert.equal(pong.toString(), 'mid');
  c.send('two ', { fin: false });
  c.send('three', { fin: true });
  c.send(Buffer.from([1, 2, 3]));
  c.close();
  await once(c, 'close');
  assert.deepEqual(got, [['one two three', false], ['\x01\x02\x03', true]]);
  s.close();
});

test('the server pings, sees the pong, and closes with a code and reason', async () => {
  let conn;
  const s = await serve((ws) => { conn = ws; });
  const c = new WebSocket(s.url);
  await once(c, 'open');
  conn.ping();
  await once(conn, 'pong');
  conn.send('bye');
  conn.close(4008, 'too slow');
  const [code, reason] = await once(c, 'close');
  assert.equal(code, 4008);
  assert.equal(reason.toString(), 'too slow');
  if (conn.readyState !== conn.CLOSED) await once(conn, 'close');
  s.close();
});

test('the client closing is seen as a close, once', async () => {
  let closes = 0;
  let conn;
  const s = await serve((ws) => { conn = ws; ws.on('close', () => { closes += 1; }); });
  const c = new WebSocket(s.url);
  await once(c, 'open');
  c.close(1000);
  const [code] = await once(c, 'close');
  assert.equal(code, 1000);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(closes, 1);
  assert.equal(conn.readyState, conn.CLOSED);
  s.close();
});

test('a client that just hangs up (no close frame) is still seen as closed', async () => {
  for (const hangUp of [(c) => c.terminate(), (c) => c._socket.end()]) {
    let conn;
    const s = await serve((ws) => { conn = ws; });
    const c = new WebSocket(s.url);
    c.on('error', () => {});
    await once(c, 'open');
    hangUp(c);
    try {
      await Promise.race([once(conn, 'close'), new Promise((_, no) => setTimeout(() => no(new Error('the server never noticed')), 2000))]);
      assert.equal(conn.readyState, conn.CLOSED);
    } finally {
      conn.terminate(); // a failure must not leave the run hanging on an open socket
      s.close();
    }
  }
});

test('a message over the cap is refused (1009), in one frame or in pieces', async () => {
  const s = await serve(() => {}, { maxPayload: 1000 });
  for (const sendIt of [(c) => c.send(Buffer.alloc(1001)), (c) => { c.send(Buffer.alloc(600), { fin: false }); c.send(Buffer.alloc(600), { fin: true }); }]) {
    const c = new WebSocket(s.url);
    await once(c, 'open');
    sendIt(c);
    const [code] = await once(c, 'close');
    assert.equal(code, 1009);
  }
  s.close();
});

test('not a WebSocket handshake: refused, and an unmasked frame ends the connection', async () => {
  const s = await serve(() => {});
  const raw = (text) => new Promise((resolve) => {
    const sock = net.connect(s.port, '127.0.0.1', () => sock.write(text));
    let out = Buffer.alloc(0);
    sock.on('data', (d) => { out = Buffer.concat([out, d]); });
    sock.on('close', () => resolve(out));
  });
  const head = 'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n';
  assert.match((await raw(`${head}\r\n`)).toString(), /^HTTP\/1\.1 400/);
  assert.match((await raw(`${head}Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 8\r\n\r\n`)).toString(), /^HTTP\/1\.1 426/);
  // a good handshake, then a frame without the mask bit: protocol error 1002
  const out = await raw(`${head}Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n\x81\x02hi`);
  assert.match(out.toString('latin1'), /^HTTP\/1\.1 101/);
  const frame = out.subarray(out.indexOf('\r\n\r\n') + 4);
  assert.equal(frame[0], 0x88);
  assert.equal(frame.readUInt16BE(2), 1002);
  s.close();
});
