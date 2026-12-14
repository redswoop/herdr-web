// herdr socket client. Verified against herdr 0.7.5 / protocol 17, still
// works on 0.8.2. ndjson framing, one request per connection; events.subscribe streams.
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const HERDR_SOCK = process.env.HERDR_SOCK
  || path.join(os.homedir(), '.config', 'herdr', 'herdr.sock');

export class HerdrError extends Error {
  constructor(body) {
    super(body.message);
    this.code = body.code;
  }
}

/** Can this AgentInfo take a prompt yet?
 *
 *  herdr 0.8+ only sets `interactive_ready` after a turn completes (status=done).
 *  Fresh launches land on idle with the field omitted — that's still promptable.
 *  Waiting on the bit itself made every new-chat from the web UI time out and
 *  close the pane ("agent never became promptable").
 */
export function isPromptable(a) {
  if (!a?.agent) return false;
  if (a.interactive_ready) return true;
  return a.agent_status === 'idle'
    || a.agent_status === 'done'
    || a.agent_status === 'working'
    || a.agent_status === 'blocked';
}

/** The agent's own process among a pane's `foreground_processes`.
 *
 *  `name` is the executable's file name, which isn't always the agent: on mac
 *  claude's native install runs as `versions/2.1.310`, so herdr reports
 *  name "2.1.310", argv0 "claude". Its MCP servers share the foreground group
 *  and are listed first — falling back to procs[0] bound the pane to
 *  chrome-devtools-mcp's pid, missed the session registry, and title-matched a
 *  dead transcript. Match name, then argv0's basename, then the group leader.
 */
export function agentProcess(info, kind) {
  const procs = info?.foreground_processes ?? [];
  const base = (s) => (s ?? '').split('/').pop();
  return procs.find((p) => p.name === kind)
    ?? procs.find((p) => base(p.argv0) === kind || base(p.argv?.[0]) === kind)
    ?? procs.find((p) => p.pid === info?.foreground_process_group_id)
    ?? procs[0]
    ?? null;
}

/** A tab's panes with their rects (terminal cells), left to right then top to
 *  bottom, off a `session.snapshot` layout. `isMember` picks the panes the
 *  roster carries (agents and plain terminals). Null unless at least two share
 *  the tab: a lone pane has nothing to sit beside. The web lays the tab out
 *  from these (tabTree).
 *
 *  A pane under MIN_PANE_ROWS or MIN_PANE_COLS is chrome, not a place to work
 *  (the indicator strip a plugin docks under a pane is one row): left out, the
 *  rest still slice cleanly around the hole.
 */
export const MIN_PANE_ROWS = 3;
export const MIN_PANE_COLS = 8;
export const paneIsChrome = (rect) => !!rect && (rect.height < MIN_PANE_ROWS || rect.width < MIN_PANE_COLS);
export function tabPanes(layout, isMember) {
  const panes = (layout?.panes ?? [])
    .filter((p) => p?.rect && !paneIsChrome(p.rect) && isMember(p.pane_id))
    .map((p) => ({ paneId: p.pane_id, x: p.rect.x, y: p.rect.y, w: p.rect.width, h: p.rect.height }))
    .sort((a, b) => a.x - b.x || a.y - b.y);
  return panes.length > 1 ? panes : null;
}

export function rpc(method, params = {}, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(HERDR_SOCK);
    sock.setEncoding('utf8'); // a glyph split across reads (❯) must not decode per chunk
    let buf = '';
    let settled = false;
    // Hard deadline, not sock.setTimeout: the inactivity timer dies with the
    // socket (peer FIN) and never fires against a slow-drip peer.
    const deadline = setTimeout(
      () => fail(new Error(`herdr rpc timeout: ${method}`)), timeoutMs);
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      sock.destroy();
      reject(err);
    };
    sock.on('error', fail);
    // Peer closing without a reply must settle the promise — a hung rpc()
    // wedges every caller that awaits it (roster refresh, send_keys).
    sock.on('close', () => fail(new Error(`herdr closed connection: ${method}`)));
    sock.on('connect', () => {
      sock.write(JSON.stringify({ id: '1', method, params }) + '\n');
    });
    sock.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      settled = true;
      clearTimeout(deadline);
      sock.destroy();
      try {
        const msg = JSON.parse(buf.slice(0, nl));
        if (msg.error) reject(new HerdrError(msg.error));
        else resolve(msg.result);
      } catch (e) { reject(e); }
    });
  });
}

// Persistent event stream. Calls onEvent(evt) per event line, onDown(err)
// when the connection drops (caller decides about reconnecting).
export function subscribe(subscriptions, onEvent, onDown) {
  const sock = net.connect(HERDR_SOCK);
  sock.setEncoding('utf8');
  let buf = '';
  let acked = false;
  // onDown at most once per socket: the ack-error path destroys the socket,
  // which fires 'close' — without the guard the caller's reconnect loop
  // doubles on every failed subscribe.
  let downed = false;
  const down = (err) => { if (!downed) { downed = true; onDown(err); } };
  sock.on('connect', () => {
    sock.write(JSON.stringify({
      id: '1', method: 'events.subscribe', params: { subscriptions },
    }) + '\n');
  });
  sock.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (!acked) {
        acked = true;
        if (msg.error) { sock.destroy(); down(new HerdrError(msg.error)); return; }
        continue;
      }
      onEvent(msg);
    }
  });
  sock.on('error', () => {});
  sock.on('close', () => down(acked ? null : new Error('subscribe closed before ack')));
  return () => sock.destroy();
}
