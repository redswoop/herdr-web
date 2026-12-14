// lib/term.js: the attach wrapper and its pty bridge, without herdr. The
// attach command is swapped (HERDR_WEB_ATTACH_CMD) for a shell that behaves
// like a terminal program: it needs a real tty, a size, and a way to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachCommand, attachEnv, attachTerminal, clampSize, endReason } from '../lib/term.js';

const RESTORE = '\x1b[?1049l\x1b[?25h\x1b[0 q';

test('endReason: herdr\'s parting line, which follows the tty restore with no newline', () => {
  assert.equal(endReason(`${RESTORE}herdr: server shut down: terminal term_1 exited\r\n`, 1).reason, 'exited');
  assert.equal(endReason(`${RESTORE}herdr: server shut down: terminal attach taken over\r\n`, 1).reason, 'taken');
  const busy = endReason(`${RESTORE}herdr: server shut down: terminal attach failed: terminal term_1 already has an attached client; retry with --takeover\r\n`, 1);
  assert.equal(busy.reason, 'busy');
  assert.match(busy.message, /already has an attached client/);
  assert.equal(endReason(`${RESTORE}herdr: server shut down: terminal attach failed: terminal term_x not found\r\n`, 1).reason, 'gone');
  assert.equal(endReason('bye\r\n', 0).reason, 'exited');
  assert.deepEqual(endReason('half a frame', 1), { reason: 'error', message: 'attach ended (1)' });
});

test('clampSize: a hostile or empty size cannot reach the pty', () => {
  assert.deepEqual(clampSize('120', '40'), { cols: 120, rows: 40 });
  assert.deepEqual(clampSize(undefined, null), { cols: 80, rows: 24 });
  assert.deepEqual(clampSize(1e9, -5), { cols: 500, rows: 1 });
  assert.deepEqual(clampSize('x', 0), { cols: 80, rows: 24 });
});

test('attachCommand / attachEnv: the real command, the test swap, and no nested-herdr markers', () => {
  assert.deepEqual(attachCommand('term_1', { env: {} }), ['herdr', 'terminal', 'attach', 'term_1']);
  assert.deepEqual(attachCommand('term_1', { takeover: true, env: { HERDR_BIN: '/x/herdr' } }), ['/x/herdr', 'terminal', 'attach', 'term_1', '--takeover']);
  assert.deepEqual(attachCommand('term_1', { env: { HERDR_WEB_ATTACH_CMD: '["fake","{terminal}"]' } }), ['fake', 'term_1']);
  const env = attachEnv('/s/demo/herdr.sock', { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', PATH: '/bin' });
  assert.equal(env.HERDR_ENV, undefined);
  assert.equal(env.HERDR_PANE_ID, undefined);
  assert.equal(env.HERDR_SOCKET_PATH, '/s/demo/herdr.sock');
  assert.equal(env.HERDR_CLIENT_SOCKET_PATH, '/s/demo/herdr-client.sock');
  assert.equal(env.TERM, 'xterm-256color');
});

function run(script, { cols = 61, rows = 7, drive }) {
  return new Promise((resolve) => {
    let out = '';
    const t = attachTerminal({
      terminalId: 'term_test',
      cols,
      rows,
      env: { ...process.env, HERDR_WEB_ATTACH_CMD: JSON.stringify(['sh', '-c', script]) },
      onData: (d) => { out += d.toString('utf8'); drive?.(t, out); },
      onEnd: (e) => resolve({ out, end: e }),
    });
  });
}

test('the bridge: a real tty at the asked size, keys in, output out, exit reported', async () => {
  let sent = false;
  const { out, end } = await run('test -t 0 && echo tty-yes; stty size; read line; echo "got:$line"', {
    drive: (t, o) => { if (!sent && /7 61/.test(o)) { sent = true; t.write('hello\r'); } },
  });
  assert.match(out, /tty-yes/);
  assert.match(out, /7 61/);
  assert.match(out, /got:hello/);
  assert.equal(end.reason, 'exited');
});

test('the bridge: resize reaches the program (SIGWINCH + new size)', async () => {
  let step = 0;
  const { out } = await run('trap "stty size" WINCH; echo ready; read a; read b', {
    drive: (t, o) => {
      if (step === 0 && /ready/.test(o)) { step = 1; t.resize(44, 9); }
      else if (step === 1 && /9 44/.test(o)) { step = 2; t.write('\r\r'); }
    },
  });
  assert.match(out, /9 44/);
});

test('the bridge: close() hangs the program up and reports "closed", not an error', async () => {
  let closed = false;
  const { end } = await run('echo up; sleep 30', { drive: (t, o) => { if (!closed && /up/.test(o)) { closed = true; t.close(); } } });
  assert.equal(end.reason, 'closed');
});

test('the bridge: a command that cannot start says so', async () => {
  const end = await new Promise((resolve) => attachTerminal({
    terminalId: 't', cols: 80, rows: 24,
    env: { ...process.env, HERDR_WEB_ATTACH_CMD: JSON.stringify(['/nonexistent/herdr-nope']) },
    onData: () => {}, onEnd: resolve,
  }));
  assert.equal(end.reason, 'error');
  assert.match(end.message, /pty-bridge|No such file/);
});
