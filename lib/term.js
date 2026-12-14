// A herdr pane as a raw terminal stream: `herdr terminal attach <terminal_id>`,
// the same client attach the TUI's own panes ride, run on a pty (pty-bridge.py)
// and handed to the caller as bytes. server.js pipes it to a WebSocket and
// xterm.js draws it.
//
// Verified against herdr 0.9.5 (the command is not in `herdr --help`):
// - the stream is herdr's re-render of the pane for THIS client's grid: a full
//   repaint on attach and on every resize, cursor-addressed diffs after
// - herdr sets the modes on the client (mouse, bracketed paste, alt screen) and
//   parses the client's input itself, so keys, paste and mouse reach the
//   program encoded for whatever mode the program is in
// - while a client is attached the pty takes that client's size; on detach it
//   goes back to the size the TUI's layout gives it
// - one attached client per terminal: a second is refused unless it passes
//   --takeover, and the one it displaces is told so
// - the end of the stream says why, as `herdr: … <reason>` on the last line
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pty-bridge.py');

export const MAX_COLS = 500;
export const MAX_ROWS = 300;
export const clampSize = (cols, rows) => ({
  cols: Math.max(2, Math.min(MAX_COLS, Math.floor(Number(cols)) || 80)),
  rows: Math.max(1, Math.min(MAX_ROWS, Math.floor(Number(rows)) || 24)),
});

/** Why an attach ended, off herdr's parting line.
 *  taken  = another client took the terminal over
 *  busy   = refused: someone else is attached (and we did not ask to take over)
 *  exited = the pane's program ended (herdr closes the pane)
 *  gone   = no such terminal
 *  error  = anything else; `message` carries herdr's words */
export function endReason(tail, code) {
  const text = String(tail ?? '').replace(/\x1b\[[0-9;?$ ]*[A-Za-z]/g, '');
  // the parting line follows the tty-restore sequences with no newline between
  const m = text.match(/(herdr|pty-bridge):\s*(?:server shut down:\s*)?([^\r\n]*)\s*$/);
  const message = m ? m[2].trim() : '';
  // the bridge's own complaint (herdr or python missing): never "the pane is gone"
  if (m?.[1] === 'pty-bridge') return { reason: 'error', message: `could not start the attach: ${message}` };
  if (/taken over/i.test(message)) return { reason: 'taken', message };
  if (/already has an attached client/i.test(message)) return { reason: 'busy', message };
  if (/\bexited\b/i.test(message)) return { reason: 'exited', message };
  if (/not found|no such|unknown terminal/i.test(message)) return { reason: 'gone', message };
  if (!message && code === 0) return { reason: 'exited', message: '' };
  return { reason: 'error', message: message || `attach ended (${code ?? 'killed'})` };
}

/** The command that attaches to a terminal. HERDR_WEB_ATTACH_CMD (a JSON
 *  argv; `{terminal}` is replaced) swaps it out for tests. */
export function attachCommand(terminalId, { takeover = false, env = process.env } = {}) {
  if (env.HERDR_WEB_ATTACH_CMD) {
    return JSON.parse(env.HERDR_WEB_ATTACH_CMD).map((a) => String(a).replace('{terminal}', terminalId));
  }
  return [env.HERDR_BIN || 'herdr', 'terminal', 'attach', terminalId, ...(takeover ? ['--takeover'] : [])];
}

/** The environment the attach runs in: pointed at the same herdr server this
 *  process talks to, and not looking like it is nested inside a herdr pane. */
export function attachEnv(sock, env = process.env) {
  const out = { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const k of Object.keys(out)) if (/^HERDR_(ENV|PANE_ID|TAB_ID|WORKSPACE_ID|PANE_RUNTIME_ID)$/.test(k)) delete out[k];
  if (sock) {
    out.HERDR_SOCKET_PATH = sock;
    out.HERDR_CLIENT_SOCKET_PATH = path.join(path.dirname(sock), 'herdr-client.sock');
  }
  return out;
}

/**
 * Attach to a terminal. Returns { write, resize, close }; `onData(buf)` gets
 * the output, `onEnd({reason, message})` fires once when the stream is over.
 */
export function attachTerminal({ terminalId, cols, rows, takeover = false, sock, onData, onEnd, env = process.env }) {
  const size = clampSize(cols, rows);
  const child = spawn(
    env.HERDR_WEB_PYTHON || 'python3',
    [BRIDGE, String(size.cols), String(size.rows), '--', ...attachCommand(terminalId, { takeover, env })],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: attachEnv(sock, env) },
  );
  let tail = '';
  let ended = false;
  let closing = false;
  const end = (code, err) => {
    if (ended) return;
    ended = true;
    onEnd(closing ? { reason: 'closed', message: '' } : err ? { reason: 'error', message: err } : endReason(tail, code));
  };
  child.stdout.on('data', (d) => {
    tail = (tail + d.toString('latin1')).slice(-600);
    onData(d);
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-400); });
  child.on('error', (e) => end(null, `could not start the terminal bridge: ${e.message}`));
  child.on('close', (code) => end(code, code === 2 || (code && stderr && !tail) ? stderr.trim() || null : null));
  // a dead child's pipes must not take the server down with EPIPE
  for (const s of [child.stdin, child.stdio[3]]) s.on('error', () => {});
  return {
    write(data) {
      if (!ended && child.stdin.writable) child.stdin.write(data);
    },
    resize(c, r) {
      const s = clampSize(c, r);
      if (!ended && child.stdio[3].writable) child.stdio[3].write(`${s.cols} ${s.rows}\n`);
    },
    close() {
      if (ended) return;
      closing = true;
      child.stdin.end();
      child.kill('SIGTERM');
      // herdr restores the tty on the way out; if it hangs, don't leak it
      setTimeout(() => { if (!ended) child.kill('SIGKILL'); }, 2000).unref();
    },
  };
}
