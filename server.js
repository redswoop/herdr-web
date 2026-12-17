// herdr-web daemon: phone-first web UI over herdr agent sessions.
// Zero deps, node >= 22.  Usage: node server.js [--port 7683] [--host 127.0.0.1|auto|0.0.0.0] [--insecure]
import http from 'node:http';
import fsp from 'node:fs/promises';
import fs, { constants as fsConstants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rpc, subscribe, isPromptable, agentProcess, tabPanes, paneIsChrome, HERDR_SOCK } from './lib/herdr.js';
import { attachTerminal, clampSize } from './lib/term.js';
import { acceptWebSocket } from './lib/ws.js';
import { adapterFor, lastTurnAt, readEvents, readEventsCached, forgetParsed, listSessions, classifyBlocked, CLAUDE_DIR, sessionPlaces, newestMtime } from './lib/adapters.js';
import { MEDIA_DIR, sweepMedia } from './lib/media.js';
import { DEMO, DEMO_ROOTS, DEMO_PROBES, demoAllowed, demoAllowDir } from './lib/demo.js';
import { liteEvents, trimEvents, windowEvents } from './lib/transcript-window.js';
import {
  parseMenuScreen, parseMenuFor, codexComposerText, piComposerText, claudeDraftText, isGrokProjectPicker, isGrokModalOverlay,
  isGrokPlanApproval, parseGrokPlanApproval, parseRewindScreen, isPiInputDialog,
  composerText, typedComposerText, parseMode, MODES, trimSalvage,
} from './lib/screen.js';
import { PushStore, Coordinator } from './lib/notify.js';
import { loadPrefs, savePrefs } from './lib/prefs.js';
import { NsfwStore } from './lib/nsfw.js';
import { places, savePins } from './lib/places.js';
import { SignalStore, SignalRunner, loadConfig as loadSignalsConfig, configPath as signalsConfigPath, stateDir as signalsStateDir } from './lib/signals.js';
import { shortHost, resolveBindHost, publicUrl, capraLink, tailscaleInfo } from './lib/host.js';

// A stray rejection (e.g. a background refresh path that missed a catch) must
// not kill a daemon whose whole job is staying up — log loudly and carry on.
process.on('unhandledRejection', (err) => {
  console.error('[herdr-web] unhandled rejection:', err);
});

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const args = process.argv.slice(2);
const argOf = (name, dflt) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : dflt;
};
const PORT = Number(argOf('--port', process.env.PORT ?? 7683));
// Loopback by default: the expected front is `tailscale serve` (or any HTTPS
// proxy) on this machine. `auto` = the tailscale IP: tailnet-only, never the
// LAN (loopback if it's down). `0.0.0.0` opens the LAN.
const HOST = await resolveBindHost(argOf('--host', '127.0.0.1'));
// `|| null`: an uncommented-but-blank Environment= line must read as "no
// token", loudly, not as a token the gate silently accepts
const TOKEN = process.env.HERDR_WEB_TOKEN || null;
if (TOKEN && TOKEN.length < 16) {
  console.error('herdr-web: HERDR_WEB_TOKEN is too short — use at least 16 random characters (`openssl rand -hex 24`).');
  process.exit(2);
}
// Anyone who reaches this port can read any file this user can and drive (or
// start, including with --dangerously-skip-permissions) agents. Off loopback,
// that needs a token — `--insecure` is the explicit opt-out for trusted nets.
const LOOPBACK = /^(127\.|::1$|localhost$)/.test(HOST);
if (!TOKEN && !LOOPBACK && !args.includes('--insecure')) {
  console.error(
    `herdr-web: refusing to listen on ${HOST} without auth.\n` +
    '  Set HERDR_WEB_TOKEN=<long random string> (cookie auth), bind loopback (--host 127.0.0.1,\n' +
    '  the default) behind an HTTPS proxy, or pass --insecure if you really want an open port.',
  );
  process.exit(2);
}
// Identity for multi-host clients: the chip label, and where a phone reaches
// us (tailscale serve HTTPS by default; --public-url for anything else).
const HOSTNAME = await shortHost();
const PUBLIC_URL = await publicUrl({ override: argOf('--public-url', null), host: HOST, port: PORT });
// Without a token the only thing between a web page and this port is the
// browser's same-origin policy, and DNS rebinding beats that: evil.com
// resolves to 127.0.0.1 and the page reads /api/file?path=~/.ssh/… as
// same-origin. The Host header is the tell — a rebound request still says
// evil.com — so a tokenless server answers only to names that are its own:
// loopback, its hostnames, its interface addresses, the public URL, and
// whatever `--allow-host a,b` adds. Non-browser clients never hit this.
const ALLOWED_HOSTS = new Set(
  [
    'localhost', '127.0.0.1', '::1', HOST, HOSTNAME, os.hostname(), os.hostname().split('.')[0],
    `${os.hostname().split('.')[0]}.local`,
    (() => { try { return new URL(PUBLIC_URL).hostname; } catch { return ''; } })(),
    // --public-url replaces PUBLIC_URL, but --host auto still hands out the
    // MagicDNS name — keep answering to it
    (await tailscaleInfo())?.dns ?? '',
    ...Object.values(os.networkInterfaces()).flat().map((i) => i?.address ?? ''),
    ...(argOf('--allow-host', '') ?? '').split(','),
  ].map((h) => h.trim().toLowerCase().replace(/^\[|\]$/g, '')).filter(Boolean),
);
function hostAllowed(req) {
  if (TOKEN) return true; // the cookie is bound to the real origin; ?token= can't be guessed
  const raw = req.headers.host;
  if (!raw) return true; // no browser sends without one
  const host = raw.startsWith('[') ? raw.slice(1, raw.indexOf(']')) : raw.replace(/:\d+$/, '');
  return ALLOWED_HOSTS.has(host.toLowerCase());
}

// Build stamp: hash of the code THIS process loaded (public/ is read from disk
// per-request, so only server-side files count). Shown in the UI header.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// constant-time compare; hashing first sidesteps the equal-length requirement
function tokenEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const h = (s) => createHash('sha256').update(s).digest();
  return timingSafeEqual(h(a), h(b));
}
const BUILD = await (async () => {
  const h = createHash('sha1');
  const libs = (await fsp.readdir(path.join(ROOT, 'lib'))).filter((f) => f.endsWith('.js')).sort().map((f) => `lib/${f}`);
  const probes = (await fsp.readdir(path.join(ROOT, 'lib', 'probes'))).filter((f) => f.endsWith('.js')).sort().map((f) => `lib/probes/${f}`);
  const files = ['server.js', ...libs, ...probes];
  for (const f of files) h.update(await fsp.readFile(path.join(ROOT, f)));
  return h.digest('hex').slice(0, 7);
})();
const BOOTED_AT = new Date().toISOString();

// ---------- push ----------
// (before the roster section: refreshRoster feeds the coordinator and runs at
// startup. blockedContext is declared below — function declarations hoist.)

const pushStore = await new PushStore().init();
const coordinator = new Coordinator(
  pushStore,
  (paneId) => blockedContext(paneId),
  Number(argOf('--notify-delay', 20_000)),
);
// what was already on the phone when the last run stopped: a restart must not
// announce "N agents done" again for work that finished hours ago
await coordinator.load();

// ---------- roster ----------

let roster = { agents: [], terminals: [], workspaces: [], tabs: [], herdrDown: false, updatedAt: 0, host: HOSTNAME };
const rosterClients = new Set(); // SSE responses

// paneId -> {status, at}: when this server last saw the pane's status flip.
// `at` is 0 for the status a pane had when first seen — boot isn't activity.
const statusSince = new Map();
// paneId -> status as of the last refresh herdr answered (see doRefreshRoster)
let lastStatus = new Map();
let rosterSeen = false;

// file -> {mtimeMs, desc}: adapter.describe() re-reads head+tail, so only
// redo it when the transcript actually moved.
const describeCache = new Map();

// What the session is about and when it last moved, from its transcript.
async function sessionMeta(adapter, file) {
  let st;
  try { st = await fsp.stat(file); } catch { return { mtimeMs: 0, desc: null, turnAt: null }; }
  const hit = describeCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;
  let desc = null;
  try { desc = adapter?.describe ? await adapter.describe(file) : null; } catch {}
  let turnAt = null;
  try { turnAt = await lastTurnAt(adapter, file); } catch {}
  const entry = { mtimeMs: st.mtimeMs, desc, turnAt };
  describeCache.set(file, entry);
  return entry;
}

// Slash commands that can stop on a confirm menu herdr doesn't report as
// blocked. Verified claude 2.1.312: `/model <alias>` mid-conversation asks
// "Switch model?" (cache warning; 1. Yes / 2. No) while herdr says idle, so
// no card ever showed — only the raw dialog mirror. The prompt route arms a
// watch on the pane; the roster refresh reads the screen of watched panes and
// promotes a menu to `blocked`, so card, push and key pad fire as for any
// prompt. The watch lapses once the screen has no menu past the grace window.
const CONFIRMING_COMMANDS = { claude: /^\/model\s+\S/ };
const DIALOG_GRACE_MS = 4000;
const dialogWatch = new Map(); // paneId -> armedAt

async function watchedDialog(paneId, kind, status) {
  const armedAt = dialogWatch.get(paneId);
  if (armedAt == null) return null;
  if (status === 'idle' || status === 'done') {
    const menu = parseMenuFor(kind, await readScreen(paneId).catch(() => ''));
    if (menu) return menu;
  }
  if (Date.now() - armedAt > DIALOG_GRACE_MS) dialogWatch.delete(paneId);
  return null;
}

// Coalesce concurrent callers (interval + event debounce) — overlapping runs
// could double-fire coordinator.onTransition for the same status change.
let refreshInFlight = null;
// sessions marked "blur the pictures" (lib/nsfw.js)
const nsfw = await new NsfwStore().load();
function refreshRoster() {
  refreshInFlight ??= doRefreshRoster().finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

async function doRefreshRoster() {
  try {
    // One RPC for the whole tree: agents + workspaces + tabs (agent entries
    // here are the same AgentInfo shape agent.list returns).
    const snap = (await rpc('session.snapshot')).snapshot ?? {};
    const snapAgents = (snap.agents ?? []).filter((a) => a.agent && demoAllowed(a.cwd));
    reportedSessions.clear();
    for (const a of snapAgents) {
      // codex (session id) and pi (session file path) only: claude's pid
      // registry already follows /clear exactly
      const rep = a.agent_session;
      if (rep?.value && ((a.agent === 'codex' && rep.kind === 'id') || (a.agent === 'pi' && rep.kind === 'path'))) {
        reportedSessions.set(a.pane_id, rep.value);
      }
    }
    const sessions = await allocateSessions(snapAgents);
    lastSessions = sessions;
    const agents = await Promise.all(snapAgents.map(async (a) => {
      const session = sessions.get(a.pane_id) ?? null;
      const repoRoot = await gitRootOf(a.cwd);
      // grok's plan-approval overlay keeps herdr at "working" (exit_plan_mode
      // stays Pending). Surface it as blocked so the card/push/key-pad fire.
      let status = a.agent_status;
      if (a.agent === 'grok' && status === 'working' && session) {
        const title = a.terminal_title_stripped ?? a.terminal_title ?? '';
        if (await grokPlanWaiting(session) || /Plan:\s*Exit/i.test(title)) {
          status = 'blocked';
        }
      }
      if (await watchedDialog(a.pane_id, a.agent, status)) status = 'blocked';
      const since = statusSince.get(a.pane_id);
      if (!since) statusSince.set(a.pane_id, { status, at: 0 });
      else if (since.status !== status) statusSince.set(a.pane_id, { status, at: Date.now() });
      const meta = session?.file
        ? await sessionMeta(adapterFor(a.agent), session.file)
        : { mtimeMs: 0, desc: null, turnAt: null };
      // last real turn, not file mtime (bookkeeping writes) or status flips
      // (done→idle fires when you merely look at the pane). Status time is
      // only the fallback for panes with no transcript turn yet.
      const lastActiveAt = meta.turnAt ?? (statusSince.get(a.pane_id).at || null);
      return {
        paneId: a.pane_id,
        workspaceId: a.workspace_id,
        tabId: a.tab_id,
        agent: a.agent,
        displayAgent: a.display_agent ?? null,
        label: a.name ?? null,
        title: a.terminal_title_stripped ?? a.terminal_title ?? '',
        status,
        cwd: a.cwd,
        repoRoot,
        focused: !!a.focused,
        launchPending: !!a.launch_pending,
        stateLabels: a.state_labels ?? {},
        revision: a.revision,
        hasTranscript: !!session,
        // an adapter reads this kind's session: the chat view can show it
        // (false = herdr knows the agent, the web only has its terminal)
        chat: !!adapterFor(a.agent),
        sessionId: session?.sessionId ?? null,
        // a parked claude's pane still owns the session it was parked from
        continuedFrom: session?.continuedFrom ?? null,
        // pictures stay blurred until tapped (sticky per session, follows the pane)
        nsfw: nsfw.paneFlag(a.pane_id, session?.sessionId ?? null, session?.continuedFrom ?? null),
        sessionTitle: meta.desc?.title ?? null,
        firstPrompt: meta.desc?.firstPrompt ?? null,
        lastActiveAt,
      };
    }));
    // demo jail: a workspace is visible only through an agent that is
    const shownWs = DEMO ? new Set(agents.map((a) => a.workspaceId)) : null;
    const workspaces = (snap.workspaces ?? []).filter((w) => !shownWs || shownWs.has(w.workspace_id)).map((w) => ({
      workspaceId: w.workspace_id,
      number: w.number,
      label: w.label,
      focused: !!w.focused,
      status: w.agent_status ?? 'unknown',
      worktree: w.worktree
        ? {
            repoName: w.worktree.repo_name ?? null,
            repoRoot: w.worktree.repo_root ?? null,
            isLinked: !!w.worktree.is_linked_worktree,
            checkoutPath: w.worktree.checkout_path ?? null,
          }
        : null,
    }));
    const layoutOf = new Map((snap.layouts ?? []).map((l) => [l.tab_id, l]));
    const rectOf = new Map((snap.layouts ?? []).flatMap((l) => (l.panes ?? []).map((p) => [p.pane_id, p.rect])));
    // Plain panes: a shell, vim, an agent herdr has not recognised (yet). The
    // web shows them as terminals (lib/term.js) beside the chats; the moment
    // herdr detects an agent in one it moves to `agents` under the same pane
    // id. None in the demo jail: a terminal is a shell outside the roots.
    const agentPanes = new Set(agents.map((a) => a.paneId));
    const terminals = DEMO ? [] : (snap.panes ?? [])
      .filter((p) => !p.agent && !agentPanes.has(p.pane_id) && !paneIsChrome(rectOf.get(p.pane_id)))
      .map((p) => ({
        paneId: p.pane_id,
        workspaceId: p.workspace_id,
        tabId: p.tab_id,
        label: p.label ?? null,
        title: p.terminal_title_stripped ?? p.terminal_title ?? '',
        cwd: p.foreground_cwd ?? p.cwd ?? null,
        focused: !!p.focused,
      }));
    const onRoster = new Set([...agentPanes, ...terminals.map((t) => t.paneId)]);
    const tabs = (snap.tabs ?? []).filter((t) => !shownWs || shownWs.has(t.workspace_id)).map((t) => ({
      tabId: t.tab_id,
      workspaceId: t.workspace_id,
      number: t.number,
      label: t.label,
      focused: !!t.focused,
      paneCount: t.pane_count,
      status: t.agent_status,
      // where its panes (agents and terminals) sit in the TUI, when two or more share the tab
      panes: tabPanes(layoutOf.get(t.tab_id), (id) => onRoster.has(id)) ?? undefined,
    }));
    // status-transition detection for push. Compared against the last GOOD
    // refresh, not the last roster: a herdr blip empties the roster, and a
    // pane that blocked (or closed) during the blip must still be noticed
    // when herdr answers again.
    {
      const prev = lastStatus;
      lastStatus = new Map(agents.map((a) => [a.paneId, a.status]));
      for (const a of agents) {
        if (prev.get(a.paneId) !== a.status) coordinator.onTransition(a, a.status);
        prev.delete(a.paneId);
      }
      for (const paneId of prev.keys()) {
        coordinator.onRemove(paneId);
        paneProcCache.delete(paneId);
        pinnedSessions.delete(paneId);
        paneBindings.delete(paneId);
        statusSince.delete(paneId);
        nsfw.forgetPane(paneId);
      }
      // /clear and pane churn leave dead transcript entries; a cold re-read
      // of a dozen heads/tails is cheap, so just drop the lot when it bloats
      if (describeCache.size > 4 * (agents.length + 8)) describeCache.clear();
      // first good look after boot: notifications remembered from the last
      // run whose pane is gone will never see a transition — retract them
      if (!rosterSeen) { rosterSeen = true; coordinator.keepOnly(new Set(lastStatus.keys())); }
    }
    roster = { agents, terminals, workspaces, tabs, herdrDown: false, updatedAt: Date.now(), build: BUILD, bootedAt: BOOTED_AT, host: HOSTNAME };
  } catch (e) {
    roster = { agents: [], terminals: [], workspaces: [], tabs: [], herdrDown: true, error: String(e.message ?? e), updatedAt: Date.now(), build: BUILD, bootedAt: BOOTED_AT, host: HOSTNAME };
  }
  const payload = `event: roster\ndata: ${JSON.stringify(roster)}\n\n`;
  for (const res of rosterClients) {
    // A write throwing on a torn-down response would reject this promise,
    // which no caller (setInterval, event debounce) catches.
    try { res.write(payload); } catch { rosterClients.delete(res); }
  }
}

// ---------- signals (lib/signals.js + lib/probes/*) ----------
// paneId -> {file, sessionId} from the last good roster refresh: the herd
// probe reads transcript tails through it (no second session resolver).
let lastSessions = new Map();
const signalStore = new SignalStore();
await signalStore.loadAcks(path.join(signalsStateDir(), 'acks.json'));
const signalRunner = new SignalRunner(signalStore, {
  roster: () => roster,
  sessionFile: (paneId) => lastSessions.get(paneId)?.file ?? null,
  config: await loadSignalsConfig(),
  hostname: HOSTNAME,
});

let refreshTimer = null;
function scheduleRefresh() { // debounce bursts of herdr events
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; refreshRoster(); }, 250);
}

function watchHerdr() {
  subscribe(
    [{ type: 'pane.created' }, { type: 'pane.closed' }, { type: 'pane.updated' },
     { type: 'pane.exited' }, { type: 'pane.agent_detected' },
     { type: 'tab.created' }, { type: 'tab.closed' }, { type: 'tab.renamed' },
     { type: 'tab.moved' }, { type: 'tab.focused' },
     { type: 'workspace.created' }, { type: 'workspace.closed' },
     { type: 'workspace.renamed' }, { type: 'workspace.moved' },
     { type: 'workspace.focused' }],
    () => scheduleRefresh(),
    () => setTimeout(watchHerdr, 2000),
  );
}
watchHerdr();

// Splits, resizes and pane moves redraw side-by-side tabs. Its own stream,
// retried slowly: a herdr too old to know these event types refuses the whole
// subscription, and that must not take the roster's stream down with it.
function watchLayout() {
  subscribe(
    [{ type: 'layout.updated' }, { type: 'pane.moved' }],
    () => scheduleRefresh(),
    (err) => setTimeout(watchLayout, err ? 60_000 : 2000),
  );
}
watchLayout();
setInterval(refreshRoster, 5000); // belt & suspenders under the event stream
refreshRoster();

// ---------- transcript resolution ----------

// When did this pane's agent process start? Linux: /proc/<pid>/stat field 22
// (clock ticks since boot, USER_HZ=100) plus btime from /proc/stat. On
// platforms without /proc (mac) this returns null and session correlation
// falls back to title/newest-mtime.
let btimeMs = undefined;
async function bootTimeMs() {
  if (btimeMs !== undefined) return btimeMs;
  try {
    const m = (await fsp.readFile('/proc/stat', 'utf8')).match(/^btime (\d+)$/m);
    btimeMs = m ? Number(m[1]) * 1000 : null;
  } catch {
    btimeMs = null;
  }
  return btimeMs;
}

// The pane's agent process: pid (grok correlates sessions by it — exact match
// against active_sessions.json) and start time (claude's created-since filter).
const paneProcCache = new Map(); // paneId -> {at, pid, startedAt}
async function paneProcess(paneId, kind) {
  const hit = paneProcCache.get(paneId);
  if (hit && Date.now() - hit.at < 30_000) return hit;
  const info = { at: Date.now(), pid: null, startedAt: null };
  try {
    const r = await rpc('pane.process_info', { pane_id: paneId });
    info.pid = agentProcess(r.process_info, kind)?.pid ?? null;
    const btime = await bootTimeMs();
    if (info.pid && btime) {
      const stat = await fsp.readFile(`/proc/${info.pid}/stat`, 'utf8');
      // fields after the parenthesized comm; starttime is field 22 overall
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = Number(fields[19]);
      if (Number.isFinite(ticks)) info.startedAt = btime + (ticks / 100) * 1000;
    }
  } catch {}
  paneProcCache.set(paneId, info);
  return info;
}

// Panes spawned with an explicit --resume know their session id up front —
// no need to guess the binding from titles/mtimes. paneId -> sessionId,
// cleared when the pane leaves the roster.
const pinnedSessions = new Map();

// What each pane resolved to last time anyone looked: paneId -> {agent,
// cwd, sessionId|null}. Siblings sharing an agent+cwd are correlated as a
// set (allocateSessions), and a single-pane lookup (transcript GET, stream
// re-resolve) excludes whatever its siblings hold, so the two paths can't
// disagree. Before this, two title-less claude panes in one cwd both
// resolved to whichever file was written last — prompt in A, and B's
// stream reset onto A's transcript.
const paneBindings = new Map();

// The session id an agent's herdr integration hook reported for its pane
// (snapshot agent_session) — exact where present. Refreshed with the roster.
const reportedSessions = new Map(); // paneId -> session id

function claimedBySiblings(paneId, agent, cwd) {
  const claimed = new Set();
  for (const [id, b] of paneBindings) {
    if (id !== paneId && b.agent === agent && b.cwd === cwd && b.sessionId) claimed.add(b.sessionId);
  }
  return claimed;
}

// Shared by the roster refresh and the API routes so every caller correlates
// pane → session file the same way. `exclude` is the joint-allocation hook;
// without it the pane's siblings' current bindings are excluded.
async function findSessionFor({ paneId, agent, cwd, title }, { exclude } = {}) {
  const adapter = adapterFor(agent);
  if (!adapter || !cwd) return null;
  const hints = {
    title: title ?? '',
    sessionId: pinnedSessions.get(paneId),
    agentSessionId: reportedSessions.get(paneId),
    exclude: exclude ?? claimedBySiblings(paneId, agent, cwd),
  };
  const p = await paneProcess(paneId, agent);
  // claude: exact pid binding via ~/.claude/sessions/<pid>.json, else the
  // created-since filter. grok: pid against active_sessions.json. codex:
  // herdr's reported session id, else the rollout the pid holds open, else
  // the created-since filter. pi: herdr's reported session file, else the
  // created-since filter.
  hints.pid = p.pid;
  if (agent === 'claude' || agent === 'codex' || agent === 'pi') hints.startedAfter = p.startedAt;
  if (agent === 'grok') hints.startedAt = p.startedAt;
  let session = null;
  try {
    session = await adapter.find(cwd, hints);
  } catch {
    session = null;
  }
  paneBindings.set(paneId, { agent, cwd, sessionId: session?.sessionId ?? null });
  return session;
}

// Correlate a roster's panes together. Panes sharing an agent+cwd go
// youngest process first — its "created since I started" window is the
// narrowest, while the oldest pane's window swallows every younger
// sibling's file — and each pick claims its session so the heuristic tiers
// can't hand the same transcript to two panes. Groups run in parallel.
async function allocateSessions(snapAgents) {
  const out = new Map();
  const groups = new Map();
  for (const a of snapAgents) {
    const key = `${a.agent}\0${a.cwd ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  await Promise.all([...groups.values()].map(async (group) => {
    const procs = await Promise.all(group.map((a) => paneProcess(a.pane_id, a.agent)));
    const order = group
      .map((a, i) => ({ a, started: procs[i].startedAt ?? 0 }))
      .sort((x, y) => y.started - x.started);
    const claimed = new Set();
    for (const { a } of order) {
      const session = await findSessionFor({
        paneId: a.pane_id,
        agent: a.agent,
        cwd: a.cwd,
        title: a.terminal_title_stripped ?? '',
      }, { exclude: claimed });
      if (session) claimed.add(session.sessionId);
      out.set(a.pane_id, session);
    }
  }));
  return out;
}

async function resolveAgent(paneId, { optional = false } = {}) {
  const a = roster.agents.find((x) => x.paneId === paneId);
  if (!a) throw httpErr(404, `no agent in pane ${paneId}`);
  const adapter = adapterFor(a.agent);
  if (!adapter) throw httpErr(422, `no adapter for agent "${a.agent}"`);
  const session = await findSessionFor(a);
  if (!session && !optional) throw httpErr(404, `no session file found for ${a.agent} in ${a.cwd}`);
  return { agent: a, adapter, session };
}

async function readScreen(paneId) {
  const r = await rpc('agent.read', { target: paneId, source: 'visible', format: 'text' });
  return r.read?.text ?? '';
}

// ANSI capture — for checks that need styling to tell user-typed text from
// the TUI's own painted hints (claude's ghost/predictive suggestions).
async function readScreenAnsi(paneId) {
  const r = await rpc('agent.read', { target: paneId, source: 'visible', format: 'ansi' });
  return r.read?.text ?? '';
}

// (classifyBlocked lives in lib/adapters.js; the screen grammars — claude ❯
// menus, grok radio menus, rewind panel, mode footer — live in lib/screen.js.)

// Answer a menu by arrowing the cursor onto the target row and pressing Enter,
// verified against the live screen between steps. Digits are unsafe on claude
// menus with a free-text row (the plan prompt): once ❯ sits in the text field,
// every digit TYPES instead of selecting — that's how a user's taps once
// became "4443" in the feedback box. `feedback` types into the free-text row
// and submits (reject-with-feedback). Returns true, or null when the screen no
// longer holds a matching menu — the caller 409s.
// (a multi-select's free-text row carries a box too: "[ ] Type something")
const INPUT_PLACEHOLDER = /^(\[[ ✔✓x]\]\s+)?(Tell Claude what to change|Type something(?: else)?\.?)$/;
async function answerByNav(paneId, { option, feedback, kind }) {
  if (kind === 'grok') {
    if (isGrokPlanApproval(await readScreen(paneId))) {
      return answerGrokPlan(paneId, { option, feedback });
    }
    return answerGrokMenu(paneId, { option });
  }
  const { read, settle, send } = menuDriver(paneId, kind);
  let menu = await read();
  if (!menu) return null;
  const inputOpt = menu.options.find((o) => o.input);
  const targetN = option ?? inputOpt?.n;
  if (!menu.options.some((o) => o.n === targetN)) return null;
  const keys = [];
  // typed text keeps focus in the input row — clear it or Enter commits junk.
  // Size the clear from the observed row content, not a fixed cap.
  if (inputOpt?.selected) {
    const n = Math.max(100, [...(inputOpt.label ?? '')].length + 20);
    for (let i = 0; i < n; i += 1) keys.push('Backspace');
  }
  // positions in cursor order, not option numbers: a multi-select's
  // unnumbered Submit row sits between options and may hold the cursor
  const order = cursorOrder(menu);
  const at = Math.max(0, cursorPos(menu));
  const target = order.indexOf(targetN);
  for (let i = 0; i < Math.abs(target - at); i += 1) keys.push(target > at ? 'Down' : 'Up');
  if (keys.length) {
    await send(keys);
    await settle();
    menu = await read();
    if (!menu?.options.find((o) => o.n === targetN)?.selected) return null;
  }
  if (feedback != null) {
    // spread, not split(''): split would break astral chars into lone surrogates
    const chars = [...feedback.replace(/\s+/g, ' ').trim()]
      .map((c) => (c === ' ' ? 'space' : c));
    if (chars.length) {
      await send(chars);
      await settle();
      // keystrokes can race the row-focus and get dropped wholesale — an
      // untouched placeholder means nothing landed, so don't Enter on it
      const row = (await read())?.options.find((o) => o.n === targetN);
      if (!row || INPUT_PLACEHOLDER.test(row.label)) return null;
    }
  }
  await send(['Enter']);
  return true;
}

// Shared plumbing for the keystroke drivers below: read the parsed menu,
// let the TUI redraw, send keys.
function menuDriver(paneId, kind) {
  return {
    read: async () => parseMenuFor(kind, await readScreen(paneId)),
    settle: (ms = 300) => new Promise((r) => setTimeout(r, ms)),
    send: (keys) => agentRpc('agent.send_keys', { target: paneId, keys }),
  };
}
// Cursor order on screen: options 1..after, the unnumbered Submit row (when
// a multi-select draws one), after+1..N. Positions in this array are what
// Up/Down counts are measured in.
function cursorOrder(menu) {
  const order = [];
  for (const o of menu.options) {
    order.push(o.n);
    if (menu.submit && o.n === menu.submit.after) order.push('submit');
  }
  return order;
}
function cursorPos(menu) {
  const order = cursorOrder(menu);
  return menu.submit?.selected ? order.indexOf('submit')
    : order.indexOf(menu.options.find((o) => o.selected)?.n);
}
const BOXED = /^\[[ ✔✓x]\]\s/;

// Multi-select AskUserQuestion (claude v2.1.318+): digits toggle boxes, and
// a bare Enter on an option row toggles that box too — it does NOT submit.
// Committing takes the cursor on the unnumbered "Submit" row under the
// free-text row, Enter, then Enter again on the "Review your answers"
// confirm ("1. Submit answers / 2. Cancel"). Older TUIs had no Submit row
// (and no [ ] boxes) and Enter committed outright — fall back to that only
// on that evidence. The Submit row is the first thing to scroll off a tall
// menu: when boxes are drawn but no row is, walk the cursor down until it
// scrolls in. Returns true only once the menu is gone or the confirm was
// answered; null when the screen stopped cooperating (caller 409s).
async function submitMultiSelect(paneId, kind) {
  const { read, settle, send } = menuDriver(paneId, kind);
  let menu = await read();
  if (!menu) return null;
  if (!menu.options.some((o) => BOXED.test(o.label))) {
    // a plain menu has nothing to "submit" — the client sent the wrong verb
    if (menu.form !== 'ask') throw httpErr(400, 'submit: not a multi-select menu');
    await send(['Enter']);
    return true;
  }
  if (!menu.submit) {
    // no Submit row drawn at all (not seen live — the row is pinned — but
    // cheap to survive): step down until one appears, bounded
    const limit = menu.options.length + 2;
    for (let i = 0; i < limit && !menu?.submit; i += 1) {
      await send(['Down']);
      await settle();
      menu = await read();
      if (!menu) return null;
    }
    if (!menu.submit) return null;
  }
  // A short pane scrolls the options under the pinned Submit row and the
  // numbering on screen has holes, so the on-screen order can't say how
  // many rows lie between the cursor and Submit: step one row at a time
  // and re-read. A menu that fits is walked in one batch.
  for (let tries = 0; tries < 12; tries += 1) {
    const order = cursorOrder(menu);
    const target = order.indexOf('submit');
    const at = cursorPos(menu);
    if (at === target) break;
    if (at < 0) return null;
    const n = menu.scrolled ? 1 : Math.abs(target - at);
    await send(Array.from({ length: n }, () => (target > at ? 'Down' : 'Up')));
    await settle();
    menu = await read();
    if (!menu?.submit) return null;
  }
  if (!menu.submit.selected) return null;
  const asked = menu.question;
  await send(['Enter']);
  // the review step: a plain numbered menu whose first row is "Submit answers"
  for (let i = 0; i < 10; i += 1) {
    await settle();
    const screen = await readScreen(paneId);
    const confirm = parseMenuFor(kind, screen);
    if (confirm && /^Submit answers/.test(confirm.options[0]?.label ?? '')) {
      // claude 2.1.346: the review is the closing tab of a several-question
      // form, reached from a single-select last question just the same, so
      // it gets its own card (it lists the answers) instead of a blind Enter
      if (confirm.form === 'ask') return true;
      if (!(await answerByNav(paneId, { option: 1, kind }))) return null;
      return true;
    }
    // "Next" on a several-question form: the next question is up
    if (confirm && confirm.question !== asked) return true;
    if (!/Review your answers|Ready to submit/.test(screen) && !confirm) return true; // no review step
  }
  // still drawn with its Submit row after all that: the Enter never landed
  // (keystroke race, parked-worker relay). Don't tell the client "ok".
  if ((await read())?.submit) return null;
  return true;
}

// Grok radio menus: a bare digit selects the row, and on permission prompts
// ("1/3:select") submits it outright; ask/picker menus want an Enter after.
// Press the digit, then Enter only if the menu is still up with the target
// selected — covers both without double-answering. Free-text feedback isn't
// wired for grok yet; callers get a 409 and fall back to typing a prompt.
async function answerGrokMenu(paneId, { option }) {
  const { read, settle, send } = menuDriver(paneId, 'grok');
  let menu = await read();
  if (!menu || option == null) return null;
  if (!menu.options.some((o) => o.n === option && !o.input)) return null;
  await send([String(option)]);
  await settle();
  menu = await read();
  if (menu?.options.find((o) => o.n === option)?.selected) {
    await send(['Enter']);
  }
  return true;
}

// Grok plan.md preview: letter keys, not digits. Esc parks focus on the
// preview (from the prompt or an in-progress comment) — it does not quit.
// 1 → a (approve), 3 → q (quit); feedback types into the prompt via s.
const GROK_PLAN_KEYS = { 1: 'a', 3: 'q' };
async function answerGrokPlan(paneId, { option, feedback }) {
  const settle = () => new Promise((r) => setTimeout(r, 300));
  const send = (keys) => agentRpc('agent.send_keys', { target: paneId, keys });
  const stillUp = async () => isGrokPlanApproval(await readScreen(paneId));
  if (!(await stillUp())) return null;
  await send(['Escape']);
  await settle();
  if (!(await stillUp())) return null;
  if (feedback != null) {
    await send(['s']);
    await settle();
    if (!(await stillUp())) return null;
    const chars = [...feedback.replace(/\s+/g, ' ').trim()]
      .map((c) => (c === ' ' ? 'space' : c));
    if (chars.length) {
      await send(chars);
      await settle();
    }
    await send(['Enter']);
    return true;
  }
  const key = GROK_PLAN_KEYS[option];
  if (!key) return null;
  await send([key]);
  return true;
}

// ---------- rewind (claude) ----------

async function rewindOp(paneId, { op, index, option }) {
  const read = async () => parseRewindScreen(await readScreen(paneId));
  const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));
  if (op === 'open') {
    let state = await read(); // maybe already open (e.g. opened in the TUI)
    if (!state) {
      const live = await rpc('agent.get', { target: paneId });
      const st = live.agent?.agent_status;
      if (st === 'working' || st === 'blocked') {
        throw httpErr(409, `agent is ${st} — rewind needs an idle session`);
      }
      // /rewind must land on an empty composer or it concatenates with the
      // draft. Style-aware: claude paints its predictive/ghost suggestions in
      // gray — only USER-typed (unstyled) text blocks the open.
      const draft = typedComposerText(await readScreenAnsi(paneId));
      if (draft) {
        throw httpErr(409, `text is sitting on the TUI composer — clear it first ("${draft.slice(0, 60)}")`);
      }
      await agentRpc('agent.prompt', { target: paneId, text: '/rewind' });
      for (let i = 0; i < 12 && !state; i += 1) {
        await settle();
        state = await read();
      }
    }
    if (!state) throw httpErr(502, 'rewind panel never appeared');
    if (state.step === 'empty') {
      // don't leave the useless panel stranded on the TUI
      await agentRpc('agent.send_keys', { target: paneId, keys: ['Escape'] });
      throw httpErr(409, 'nothing to rewind to yet');
    }
    return state;
  }
  if (op === 'select') {
    if (!Number.isInteger(index)) throw httpErr(400, 'index: integer');
    let state = await read();
    if (state?.step !== 'list') throw httpErr(409, 'no rewind list on screen');
    const target = state.checkpoints[index];
    if (!target) throw httpErr(409, 'no such checkpoint');
    const from = state.checkpoints.findIndex((c) => c.selected);
    if (index !== from) {
      const keys = Array.from({ length: Math.abs(index - from) }, () => (index > from ? 'Down' : 'Up'));
      await agentRpc('agent.send_keys', { target: paneId, keys });
      await settle();
      state = await read();
      // verify by message text, not index — a scrolling list shifts the window
      const sel = state?.step === 'list' ? state.checkpoints.find((c) => c.selected) : null;
      if (!sel || sel.message !== target.message) throw httpErr(409, 'screen changed');
    }
    await agentRpc('agent.send_keys', { target: paneId, keys: ['Enter'] });
    for (let i = 0; i < 8; i += 1) {
      await settle();
      const next = await read();
      if (next?.step === 'confirm') return next;
    }
    throw httpErr(502, 'confirm step never appeared');
  }
  if (op === 'confirm') {
    if (!Number.isInteger(option)) throw httpErr(400, 'option: integer');
    const state = await read();
    if (state?.step !== 'confirm') throw httpErr(409, 'no rewind confirm on screen');
    if (!(await answerByNav(paneId, { option }))) throw httpErr(409, 'screen changed');
    // A conversation-restore prefills the TUI composer with the rewound
    // message; stranded there it would concatenate with the next web prompt.
    // Capture it, clear it, hand it back as a draft for the web composer.
    await settle(900);
    const draft = composerText(await readScreen(paneId));
    if (draft) {
      // clear count sized from the draft itself — a fixed cap strands the tail
      // of a long restored message in the TUI composer
      const n = Math.max(300, [...draft].length + 40);
      await agentRpc('agent.send_keys', {
        target: paneId,
        keys: Array.from({ length: n }, () => 'Backspace'),
      });
    }
    return { ok: true, draft: draft || null };
  }
  if (op === 'cancel') {
    if (await read()) await agentRpc('agent.send_keys', { target: paneId, keys: ['Escape'] });
    return { step: 'closed' };
  }
  throw httpErr(400, 'op: open|select|confirm|cancel');
}

// ---------- permission mode (claude) ----------
// herdr's "Shift+Tab" key name is accepted but claude never sees a backtab —
// send raw CSI Z instead. The three keys land in one send_keys rpc → one pty
// write → parsed as shift+tab. (Split across writes the bare Escape would
// interrupt the turn; verified stable across many presses, and the verify
// loop below catches a press that didn't take.) NOT valid for grok: its TUI
// types the raw `[Z` into the composer instead of decoding a backtab.
const SHIFT_TAB_KEYS = ['Escape', '[', 'Z'];

// Set the mode by verified shift+tab cycling: read footer → press → re-read,
// never more than a full ring. Refuses while blocked — shift+tab is
// overloaded on prompts (plan prompt: "approve with this feedback"; write
// prompts: "allow all edits this session"), so a press there answers the
// prompt instead of cycling. Same read-verify-act contract as answerByNav.
async function setMode(paneId, target) {
  const a = roster.agents.find((x) => x.paneId === paneId);
  if (a && a.agent !== 'claude') throw httpErr(422, `no permission modes for "${a.agent}"`);
  const live = await rpc('agent.get', { target: paneId });
  if (live.agent?.agent_status === 'blocked') {
    throw httpErr(409, 'agent is waiting on a prompt — answer it first');
  }
  let first = null;
  for (let i = 0; i < 6; i += 1) {
    const screen = await readScreen(paneId);
    if (parseMenuScreen(screen)) {
      throw httpErr(409, 'a menu is on screen — answer it first');
    }
    const cur = parseMode(screen);
    if (cur === target) return cur;
    if (cur === 'unknown') throw httpErr(409, "can't read the current mode off the screen");
    if (first === null) first = cur;
    else if (cur === first) break; // wrapped the ring without hitting target
    await agentRpc('agent.send_keys', { target: paneId, keys: SHIFT_TAB_KEYS });
    await new Promise((r) => setTimeout(r, 350));
  }
  const err = httpErr(409, `"${target}" isn't reachable in this session's mode cycle`);
  err.mode = parseMode(await readScreen(paneId));
  throw err;
}

// The plan prompt's footer names the saved plan file ("ctrl+g to edit in VS
// Code · ~/.claude/plans/….md") — the only place the plan markdown is
// readable while the prompt is up.
async function attachPlanFile(ctx, screen) {
  const m = screen.match(/[~/]\S*\/\.claude\/plans\/\S+\.md/);
  if (!m) return;
  try {
    const file = m[0].replace(/^~(?=\/)/, os.homedir());
    if (DEMO && !file.startsWith(CLAUDE_DIR + path.sep)) return;
    ctx.plan = (await fsp.readFile(file, 'utf8')).slice(0, 20_000);
    ctx.planFile = m[0];
  } catch {}
}

// grok writes the plan to the session dir, not a path advertised on screen.
async function attachGrokPlanFile(ctx, session) {
  if (ctx.plan || !session?.file) return;
  try {
    ctx.plan = (await fsp.readFile(path.join(path.dirname(session.file), 'plan.md'), 'utf8')).slice(0, 20_000);
  } catch {}
}

// ~/.grok/sessions/<cwd>/<id>/plan_mode.json — the cheap roster signal that
// grok is sitting on the approval overlay while herdr still says "working".
async function grokPlanWaiting(session) {
  if (!session?.file) return false;
  try {
    const j = JSON.parse(await fsp.readFile(path.join(path.dirname(session.file), 'plan_mode.json'), 'utf8'));
    return j.awaiting_plan_approval === true;
  } catch {
    return false;
  }
}

// What is the agent blocked ON? Session file first (pending tool_use), then
// the visible screen parsed for a numbered menu. Shared by the API route and
// the push coordinator (the notification body carries the question).
async function blockedContext(paneId) {
  const { agent, adapter, session } = await resolveAgent(paneId, { optional: true });
  // live status, not the roster cache — the cache can lag the event
  const live = await rpc('agent.get', { target: paneId });
  const herdrBlocked = live.agent?.agent_status === 'blocked';
  if (!herdrBlocked) {
    // grok plan approval: herdr stays working while the TUI waits on a/s/q
    if (agent.agent === 'grok' && live.agent?.agent_status === 'working') {
      try {
        const grokPlan = parseGrokPlanApproval(await readScreen(paneId));
        if (grokPlan) {
          await attachGrokPlanFile(grokPlan, session);
          return grokPlan;
        }
      } catch {}
    }
    // a confirm a slash command drew (see CONFIRMING_COMMANDS)
    return (await watchedDialog(paneId, agent?.agent, live.agent?.agent_status)) ?? { kind: 'none' };
  }
  // no session file yet (fresh session) → straight to the screen parser
  const { events } = session ? await readEvents(adapter, session.file, 0) : { events: [] };
  let ctx = classifyBlocked(events);
  if (ctx.kind === 'unknown') {
    const screen = await readScreen(paneId);
    const grokPlan = agent.agent === 'grok' ? parseGrokPlanApproval(screen) : null;
    if (grokPlan) {
      ctx = grokPlan;
      await attachGrokPlanFile(ctx, session);
    } else {
      const menu = parseMenuFor(agent.agent, screen);
      // no pending tool_use to name the tool (claude flushes ExitPlanMode to the
      // session file only with its result), but a feedback row on a claude menu
      // can only be the plan-approval prompt (grok ask menus carry one too —
      // their pending tool_call classifies above, so they never reach here)
      if (agent.agent === 'claude' && menu?.form !== 'ask' && menu?.options.some((o) => o.input)) {
        ctx = { kind: 'plan', plan: '', question: menu.question, options: menu.options };
        await attachPlanFile(ctx, screen);
      } else if (agent.agent === 'claude' && menu && !menu.form && !menu.nav && menu.detail
        && /^Do you want to\b/i.test(menu.question)) {
        // claude 2.1.346 writes a tool call to the session file only with
        // its result, so a permission prompt has no pending call to classify.
        // Build the same card off the dialog — its title row ("Bash command",
        // "Create file"), then what it would run — so the card says what is
        // being approved and keeps its identity check (promptOf).
        const [title, ...rest] = menu.detail.split('\n');
        ctx = {
          kind: 'permission',
          tool: title.replace(/ command$/, ''),
          detail: rest.join('\n') || menu.question,
          options: menu.options,
        };
      } else {
        ctx = menu ?? { kind: 'unknown' };
      }
    }
  } else if (ctx.kind === 'permission' || ctx.kind === 'plan') {
    // permission prompts aren't uniform (Yes/No vs Yes/Yes-always/No…) — read
    // the real options off the screen so an answer can't hit the wrong number;
    // when nothing parses, callers must not guess digits. grok plan approval
    // is a letter-key overlay, not a radio menu.
    try {
      const screen = await readScreen(paneId);
      const grokPlan = agent.agent === 'grok' ? parseGrokPlanApproval(screen) : null;
      if (grokPlan) {
        ctx.options = grokPlan.options;
        ctx.question = grokPlan.question;
        ctx.dialect = 'grok';
        if (grokPlan.comments) ctx.comments = grokPlan.comments;
      } else {
        const menu = parseMenuFor(agent.agent, screen);
        if (menu) {
          ctx.options = menu.options;
          if (ctx.kind === 'plan') ctx.question = menu.question;
          // pi's tool_use text is the raw JSON args; the gate shows the command
          if (agent.agent === 'pi' && menu.detail) ctx.detail = menu.detail;
        }
      }
      if (ctx.kind === 'plan' && !ctx.plan) {
        await attachPlanFile(ctx, screen);
        await attachGrokPlanFile(ctx, session);
      }
    } catch {}
    // pi's gate also opens a free-text "why not?" box — the classic 1/2/3
    // guess would type digits into it; leave that one to the key pad
    if (agent.agent === 'pi' && ctx.kind === 'permission' && !ctx.options) ctx = { kind: 'unknown' };
  }
  const prompt = promptOf(ctx);
  if (prompt) ctx.prompt = prompt;
  return ctx;
}

// Which permission prompt is this? Two of them look the same as menus
// ("1. Yes / 2. No"), so a card drawn for one could approve the next: the
// card echoes this id with its answer and the answer route checks it against
// the screen as it is now. Permission only: tool + detail come from the
// pending tool call and hold still, where plan/ask text is re-derived from
// several places and a false "screen changed" there would cost more than it saves.
function promptOf(ctx) {
  // a menu is named by its tab row and question, not its options: the cursor
  // and a multi-select's boxes move under the same card. On a several-question
  // form the card for question 1 is still on the client for a beat after its
  // answer lands, and a second tap would answer question 2 unseen.
  if (ctx?.kind === 'menu' || ctx?.kind === 'plan') {
    const name = `${ctx.header ?? ''}\n${ctx.question ?? ''}`.replace(/[ \t]+/g, ' ');
    return `${ctx.kind}:${createHash('sha1').update(name).digest('hex').slice(0, 12)}`;
  }
  if (ctx?.kind !== 'permission') return null;
  const detail = String(ctx.detail ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return `perm:${createHash('sha1').update(`${ctx.tool ?? ''}\n${detail}`).digest('hex').slice(0, 12)}`;
}

// one answer at a time per pane: a double tap must not send its second Enter
// into whatever prompt came up after the first
const answering = new Map();
function onePerPane(paneId, fn) {
  const run = (answering.get(paneId) ?? Promise.resolve()).catch(() => {}).then(fn);
  answering.set(paneId, run);
  const done = () => { if (answering.get(paneId) === run) answering.delete(paneId); };
  run.then(done, done);
  return run;
}


// ---------- projects ----------
// "Project" = a git repo (identified by its main checkout root) or, for
// non-repo panes, a bare directory. Sources: live roster cwds, workspace
// checkouts, and the dirs encoded in ~/.claude/projects — a free index of
// everywhere claude has ever run.

const gitRootCache = new Map(); // dir -> {at, root}
async function gitRootOf(dir) {
  if (!dir) return null;
  const hit = gitRootCache.get(dir);
  if (hit && Date.now() - hit.at < 60_000) return hit.root;
  let root = null;
  let cur = path.resolve(dir);
  for (;;) {
    try {
      await fsp.access(path.join(cur, '.git'));
      root = cur;
      break;
    } catch {}
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  gitRootCache.set(dir, { at: Date.now(), root });
  return root;
}

// ~/.claude/projects encodes /home/me/src/herdr-web as
// -home-me-src-herdr-web: every / AND every literal - become '-'. Decode by
// DFS over "next dash is a separator or part of the name", pruning on
// directory existence. Shorter components are tried first, so nesting wins
// over dashed names when both exist.
const decodeCache = new Map(); // encoded -> path|null
async function decodeClaudeProjectDir(encoded) {
  if (decodeCache.has(encoded)) return decodeCache.get(encoded);
  const parts = encoded.replace(/^-/, '').split('-');
  let found = null;
  async function walk(base, i) {
    if (found) return;
    if (i === parts.length) {
      found = base;
      return;
    }
    let comp = '';
    for (let j = i; j < parts.length && !found; j += 1) {
      // strict slice-join: a `--` run yields an empty part, and the old
      // `comp ? … : parts[j]` treated that as "not started yet", making a
      // component with a leading dash (-home-…) undecodable
      comp = j === i ? parts[j] : `${comp}-${parts[j]}`;
      if (!comp) continue; // no empty path components; '' only arises mid-accumulation
      const cand = path.join(base, comp);
      try {
        if ((await fsp.stat(cand)).isDirectory()) await walk(cand, j + 1);
      } catch {}
    }
  }
  if (encoded.startsWith('-')) await walk('/', 0);
  decodeCache.set(encoded, found);
  return found;
}

async function listProjects() {
  // dir -> {live, lastActive}
  const seen = new Map();
  const note = (dir, { live = 0, lastActive = 0 } = {}) => {
    if (!dir) return;
    const cur = seen.get(dir) ?? { live: 0, lastActive: 0 };
    cur.live += live;
    cur.lastActive = Math.max(cur.lastActive, lastActive);
    seen.set(dir, cur);
  };
  for (const a of roster.agents) note(a.cwd, { live: 1, lastActive: roster.updatedAt });
  for (const w of roster.workspaces ?? []) note(w.worktree?.checkoutPath);
  try {
    const base = path.join(CLAUDE_DIR, 'projects');
    for (const ent of await fsp.readdir(base, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const dir = await decodeClaudeProjectDir(ent.name);
      if (!dir) continue;
      note(dir, { lastActive: await newestMtime(path.join(base, ent.name)) });
    }
  } catch {}
  // pi- and grok-only folders have no claude project dir
  for (const p of await sessionPlaces()) {
    if (await fsp.stat(p.dir).then((st) => st.isDirectory(), () => false)) note(p.dir, p);
  }
  // collapse to repo identity where the dir is inside a repo
  const projects = new Map(); // key -> project
  for (const [dir, info] of seen) {
    if (!demoAllowed(dir)) continue;
    const root = await gitRootOf(dir);
    const key = root ?? dir;
    const p = projects.get(key) ?? {
      key,
      path: key,
      name: path.basename(key),
      repo: !!root,
      live: 0,
      lastActive: 0,
      dirs: [],
    };
    p.live += info.live;
    p.lastActive = Math.max(p.lastActive, info.lastActive);
    if (!p.dirs.includes(dir)) p.dirs.push(dir);
    projects.set(key, p);
  }
  // the roots themselves are always on offer, history or not
  if (DEMO) {
    for (const root of DEMO_ROOTS) {
      if (!projects.has(root)) {
        projects.set(root, { key: root, path: root, name: path.basename(root), repo: !!(await gitRootOf(root)), live: 0, lastActive: 0, dirs: [root] });
      }
    }
  }
  return [...projects.values()].sort(
    (a, b) => b.live - a.live || b.lastActive - a.lastActive || a.name.localeCompare(b.name),
  );
}

// worktree.list is repo-anchored: it wants a cwd inside the repo.
async function listWorktrees(cwd) {
  const r = await rpc('worktree.list', { cwd });
  return {
    repoKey: r.source?.repo_key ?? null,
    repoName: r.source?.repo_name ?? null,
    repoRoot: r.source?.repo_root ?? null,
    worktrees: (r.worktrees ?? []).map((t) => ({
      path: t.path,
      branch: t.branch ?? null,
      label: t.label,
      openWorkspaceId: t.open_workspace_id ?? null,
      isLinked: !!t.is_linked_worktree,
    })),
  };
}

// ---------- new chats ----------

// Agent kinds come from herdr's detection manifests (all *supported* kinds);
// "installed" = the canonical executable (named after the kind) is findable,
// so the picker can dim what would fail to start. agent.start runs through
// the pane's login shell, not this daemon — under systemd our PATH is
// minimal — so also probe the usual install dirs.
async function listKinds() {
  const r = await rpc('server.agent_manifests');
  const dirs = [...new Set([
    ...(process.env.PATH ?? '').split(path.delimiter),
    path.join(os.homedir(), '.local', 'bin'),
    path.join(os.homedir(), 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/home/linuxbrew/.linuxbrew/bin',
  ])].filter(Boolean);
  return Promise.all((r.manifests ?? []).map(async (m) => {
    let installed = false;
    for (const d of dirs) {
      try {
        await fsp.access(path.join(d, m.agent), fsConstants.X_OK);
        installed = true;
        break;
      } catch {}
    }
    // a manifest may be a function (pi's model list comes from a store file)
    const cmds = adapterFor(m.agent)?.commands;
    return {
      kind: m.agent,
      version: m.active_version ?? null,
      installed,
      commands: (typeof cmds === 'function' ? await cmds() : cmds) ?? [],
    };
  }));
}

// herdr agent names must match ^[a-z][a-z0-9_-]{0,31}$ — fold whatever the
// user typed into that ("My cool chat" → "my-cool-chat"). Returns '' when
// nothing survives; callers fall back to a generated name. The pretty
// original still goes on the tab label, which herdr doesn't constrain.
function cleanAgentName(raw) {
  return (raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '')
    .replace(/-{2,}/g, '-')
    .replace(/-+$/, '')
    .slice(0, 32);
}

// tab.create (or workspace.create / worktree.create / worktree.open) →
// agent.start → wait until the agent is promptable. agent.start only means
// herdr *detected* the process (often still launch_pending); prompts are
// refused with "not an active named agent" until interactive_ready flips
// true a few seconds later. We hold the create response until then so the
// first message from the web UI doesn't race that window. On failure the
// pane we just made is closed again so misfires don't litter the TUI with
// empty shells.
//
// worktree: { repoCwd, branch?, base?, path? } — create (or open, when `path`
// names an existing checkout) a worktree-bound workspace and start there.
//
// resume: a session uuid — spawns with --resume (claude and grok both take
// it; codex spells it `codex resume <id>`, pi `--session <id>`) and pins the pane's transcript
// binding to that session, skipping the
// title/mtime guesswork (a resumed file is old, so the
// created-since-process-start filter in claudeFindSession would otherwise
// reject it until the ai-title lands).
async function createChat({ kind, name, cwd, workspaceId, label, args, worktree, resume } = {}) {
  if (!kind || typeof kind !== 'string') throw httpErr(400, 'kind required');
  if (resume !== undefined) {
    if (!['claude', 'grok', 'codex', 'pi'].includes(kind)) throw httpErr(400, `resume not supported for ${kind}`);
    if (typeof resume !== 'string' || !/^[\w-]+$/.test(resume)) throw httpErr(400, 'resume: session id');
    args = kind === 'codex' ? ['resume', resume, ...(args ?? [])]
      : [...(args ?? []), kind === 'pi' ? '--session' : '--resume', resume];
  }
  const untilde = (s) => (s ? s.replace(/^~(?=\/|$)/, os.homedir()) : null);
  const dir = untilde(cwd);
  if (DEMO) {
    if (!demoAllowed(dir)) throw httpErr(403, 'demo instance: that directory is not on the allowlist');
    if (worktree?.repoCwd && !demoAllowed(untilde(worktree.repoCwd))) throw httpErr(403, 'demo instance: that repo is not on the allowlist');
    if (workspaceId && !roster.workspaces.some((w) => w.workspaceId === workspaceId)) throw httpErr(404, 'no such workspace');
  }
  const opts = { cwd: dir, label: label || null, focus: false };
  let ws = workspaceId || null;
  let pane = null;
  let tab = null;
  if (!ws && worktree) {
    if (!worktree.repoCwd) throw httpErr(400, 'worktree.repoCwd required');
    const params = { cwd: untilde(worktree.repoCwd), focus: false };
    let r;
    if (worktree.path) {
      r = await rpc('worktree.open', { ...params, path: untilde(worktree.path) });
      if (r.already_open) {
        // don't agent.start into the workspace's existing shell — add a tab,
        // cwd'd into the checkout
        ws = r.workspace?.workspace_id;
        opts.cwd = r.worktree?.path ?? untilde(worktree.path);
      }
    } else {
      if (!worktree.branch) throw httpErr(400, 'worktree.branch required');
      r = await rpc('worktree.create', {
        ...params,
        branch: worktree.branch,
        base: worktree.base ?? null,
      });
    }
    if (!ws) {
      ws = r.workspace?.workspace_id;
      pane = r.root_pane ?? null;
      tab = r.tab ?? null;
      opts.cwd = null; // the worktree checkout is the pane's cwd already
    }
  }
  if (!ws) {
    const r = await rpc('workspace.create', opts);
    ws = r.workspace?.workspace_id;
    pane = r.root_pane ?? null;
    tab = r.tab ?? null;
  }
  if (!pane) {
    const r = await rpc('tab.create', { ...opts, workspace_id: ws });
    pane = r.root_pane;
    tab = r.tab ?? null;
  }
  if (resume) pinnedSessions.set(pane.pane_id, resume);
  // pane ids can carry uppercase (w1:pC) — lowercase the generated fallback
  // or it fails herdr's name rule
  const agentName =
    cleanAgentName(name) || `${kind}-${pane.pane_id.replace(/\W+/g, '').toLowerCase()}`;
  // A fresh pane's shell takes a beat to come up; herdr rejects agent.start
  // with "not an available shell" until then, so retry that specific error.
  const startedAt = Date.now();
  for (;;) {
    try {
      await rpc(
        'agent.start',
        { name: agentName, kind, pane_id: pane.pane_id, args: args ?? [] },
        { timeoutMs: 45_000 },
      );
      break;
    } catch (e) {
      const msg = String(e.message ?? e);
      if (/not an available shell/i.test(msg) && Date.now() - startedAt < 10_000) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      pinnedSessions.delete(pane.pane_id);
      try { await rpc('pane.close', { pane_id: pane.pane_id }); } catch {}
      throw httpErr(502, `couldn't start ${kind}: ${msg}`);
    }
  }
  try {
    await waitAgentPromptable(pane.pane_id);
    // A fresh grok in a directory it hasn't seen before opens a full-screen
    // "Run Grok Build in a project directory?" picker that swallows any
    // prompt sent under it. The caller already chose the directory — answer
    // option 1 (current dir) on their behalf. (option digit selects the radio
    // row; Enter submits.)
    if (kind === 'grok') {
      for (let i = 0; i < 8; i += 1) {
        if (!isGrokProjectPicker(await readScreen(pane.pane_id))) break;
        await agentRpc('agent.send_keys', { target: pane.pane_id, keys: ['1'] });
        await new Promise((r) => setTimeout(r, 400));
        await agentRpc('agent.send_keys', { target: pane.pane_id, keys: ['Enter'] });
        await new Promise((r) => setTimeout(r, 600));
      }
    }
  } catch (e) {
    console.error(`createChat ${kind} ${pane.pane_id}: ${e.message ?? e}`);
    pinnedSessions.delete(pane.pane_id);
    try { await rpc('pane.close', { pane_id: pane.pane_id }); } catch {}
    throw httpErr(502, `couldn't start ${kind}: ${e.message ?? e}`);
  }
  // The label param on tab/workspace.create is ignored and launch-time agent
  // names can be dropped once detection settles — rename explicitly instead.
  // Tab gets the user's text verbatim; the agent gets the cleaned form.
  if ((name ?? '').trim()) {
    if (tab) await rpc('tab.rename', { tab_id: tab.tab_id, label: name.trim() }).catch(() => {});
    if (cleanAgentName(name)) {
      await rpc('agent.rename', { target: pane.pane_id, name: cleanAgentName(name) }).catch(() => {});
    }
  }
  refreshRoster();
  return { paneId: pane.pane_id, tabId: tab?.tab_id ?? null, workspaceId: ws };
}

// agent.start returns before detection settles; agent.prompt fails with
// "not an active named agent" until the pane has an agent + a real status.
// (herdr 0.8+ no longer sets interactive_ready on a fresh idle launch — see
// isPromptable.) Poll agent.get so createChat doesn't hand back a pane the
// client can't talk to yet.
// Promptable by status isn't the whole story: agent.prompt is also refused
// while `launch_pending` is set, and a hook-authority agent (pi, codex) sits
// on idle+launch_pending until its own startup report lands, ~4-7s after
// agent.start. A client that sends its first message the moment create
// returns hit that window every time. Hold on for the flag too, but only
// for a while — a pane whose report got lost is still alive (see promptRaw).
async function waitAgentPromptable(paneId, { timeoutMs = 15_000, pendingMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let promptableAt = 0;
  while (Date.now() < deadline) {
    try {
      const r = await rpc('agent.get', { target: paneId });
      const a = r.agent ?? r;
      last = a;
      if (isPromptable(a)) {
        promptableAt ||= Date.now();
        if (!a.launch_pending || Date.now() - promptableAt > pendingMs) return a;
      }
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  const detail = last?.message ?? (last ? `status=${last.agent_status} ready=${last.interactive_ready}` : '');
  throw new Error(`agent never became promptable${detail ? ` (${detail})` : ''}`);
}

// Grok's fullscreen viewer overlays swallow injected prompts (see
// isGrokModalOverlay). Close one before typing. Escape goes ONLY when the
// footer signature is on screen, so a busy agent can never be interrupted by
// mistake; loops because a `/` we typed earlier may have opened the viewer's
// own search box, which takes the first Esc.
async function dismissOverlay(paneId, kind) {
  if (kind !== 'grok') return;
  try {
    for (let i = 0; i < 3; i += 1) {
      if (!isGrokModalOverlay(await readScreen(paneId))) return;
      console.warn(`fullscreen overlay owns ${paneId} — sending Escape`);
      await agentRpc('agent.send_keys', { target: paneId, keys: ['Escape'] });
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch {}
}

// agent.prompt acking does not mean the text arrived. Three known failures:
// claude occasionally eats the trailing Enter (text stranded on the
// composer), grok drops the whole burst when the prompt races the TUI's
// input loop right after launch — interactive_ready is already true but the
// launch splash still owns the screen and the keys go nowhere — and grok's
// fullscreen viewer swallows the text entirely while it's open. Peek at the
// screen shortly after and heal all three: nudge Enter when stranded, retype
// when vanished, Escape the overlay first when one owns the pane. Screen grammar this relies on: grok's composer is boxed
// (`│ ❯ …`), its sent-message echo is a bare `❯ …`; claude's composer is the
// `❯ …` row inside the prompt box (directly under a rule) and its echo is a
// bare `❯ …` out in the transcript — the echo was `>` once, and reading it
// as a stranded draft nudged an Enter into every turn a web prompt started
// (claudeDraftText in lib/screen.js). Retype ONLY while the pane still looks
// untouched (empty composer + agent not busy) so a slow-rendering send or a
// user typing in the TUI can never be double-sent.
async function verifyPromptLanded(paneId, text, attempt = 1) {
  await new Promise((r) => setTimeout(r, 800 * attempt));
  const head = text.trim().split('\n')[0].replace(/\s+/g, ' ').slice(0, 20).trim();
  if (!head) return;
  try {
    const screen = await readScreen(paneId);
    const lines = screen.split('\n');
    const textOf = (l) => l.replace(/^.*❯/, '').replace(/│\s*$/, '').replace(/\s+/g, ' ').trim();
    const boxed = (l) => /│\s*❯/.test(l);
    const norm = (s) => s.replace(/\s+/g, ' ');
    // stranded on a composer → the Enter got eaten; nudge. (If the text
    // cleared between read and nudge, Enter on an empty composer is a no-op.)
    const kind = roster.agents.find((x) => x.paneId === paneId)?.agent;
    // codex: the composer is the LAST ›-line (earlier ones are sent echoes).
    // Nudge a stranded prompt; no retype tier — an empty codex composer
    // shows placeholder text a plain capture can't tell from a user's draft.
    if (kind === 'codex') {
      if (norm(codexComposerText(screen) ?? '').startsWith(head)) {
        console.warn(`prompt stranded on input line of ${paneId} — nudging with Enter`);
        await agentRpc('agent.send_keys', { target: paneId, keys: ['Enter'] });
      }
      return;
    }
    // pi: no prompt glyph — the composer is the rows between the last two
    // ─ rules. Same nudge-only policy as codex.
    if (kind === 'pi') {
      if (norm(piComposerText(screen) ?? '').trim().startsWith(head)) {
        console.warn(`prompt stranded on input line of ${paneId} — nudging with Enter`);
        await agentRpc('agent.send_keys', { target: paneId, keys: ['Enter'] });
      }
      return;
    }
    // grok's composer is the boxed ❯ row (its bare ❯ is a sent echo);
    // claude's is the ❯ row inside the prompt box — its echo is a bare ❯ too
    const composer = (s) => {
      if (kind === 'grok') return s.split('\n').filter((l) => boxed(l) && textOf(l).startsWith(head)).map(textOf).join('\n');
      const draft = norm(claudeDraftText(s) ?? '').trim();
      return draft.startsWith(head) ? draft : '';
    };
    const stranded = !!composer(screen);
    if (stranded) {
      // Stranded, or still arriving? A pane whose claude has parked its
      // conversation into a background worker relays keystrokes to it and
      // lags: 800ms in, the composer showed "Hell" of a "Hello" and the nudge
      // submitted the fragment. Re-read once; nudge only a composer that has
      // stopped changing, otherwise come back for another look.
      const before = composer(screen);
      await new Promise((r) => setTimeout(r, 500));
      const again = composer(await readScreen(paneId));
      if (again !== before) {
        if (attempt < 4) await verifyPromptLanded(paneId, text, attempt + 1);
        return;
      }
      if (!again) return; // cleared between reads — it landed
      console.warn(`prompt stranded on input line of ${paneId} — nudging with Enter`);
      await agentRpc('agent.send_keys', { target: paneId, keys: ['Enter'] });
      return;
    }
    // any other trace of the text on screen (sent echo, streaming turn) or a
    // busy agent means it landed — done.
    if (lines.some((l) => norm(l).includes(head))) return;
    // a dialog/menu owns the screen (startup picker, permission prompt whose
    // status hasn't flipped yet) — retyping would type into it; hands off
    if (parseMenuFor(kind, screen)) return;
    // grok's fullscreen viewer swallowed the keys — close it before the
    // retype below can feed it more hotkey characters
    if (kind === 'grok' && isGrokModalOverlay(screen)) await dismissOverlay(paneId, kind);
    const a = (await rpc('agent.get', { target: paneId }).catch(() => ({}))).agent ?? {};
    if (a.agent_status && !['idle', 'done', 'unknown'].includes(a.agent_status)) return;
    // composer holds other text (user typing in the TUI?) — hands off
    if (lines.some((l) => l.includes('❯') && textOf(l) && (kind !== 'grok' || boxed(l)))) return;
    if (attempt >= 3) {
      console.warn(`prompt to ${paneId} never landed — gave up after ${attempt} attempts`);
      return;
    }
    console.warn(`prompt to ${paneId} vanished — retyping (attempt ${attempt + 1})`);
    await agentRpc('agent.prompt', { target: paneId, text });
    await verifyPromptLanded(paneId, text, attempt + 1);
  } catch {}
}

// herdr transiently refuses agent-targeted input while launch_pending (and
// around later launch-record expiry) with "not an active named agent" for a
// live pane. Retry across the ~3s window rather than failing the first tap.
async function agentRpc(method, params) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      return await rpc(method, params);
    } catch (e) {
      if (!isNotReady(e)) throw e;
      if (Date.now() >= deadline) throw e;
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

const isNotReady = (e) => /not an active named agent/i.test(String(e?.message ?? e));

// agent.prompt refused for a pane that is plainly alive. Agents whose
// integration holds "full lifecycle hook authority" (pi, codex: herdr skips
// screen detection for them) only leave launch_pending when a state report
// arrives FROM INSIDE THE PANE — outside pane.report_agent calls are
// accepted but don't clear it (measured 2026-10-19), and pi's extension
// sends its one startup report with a two-second budget and no retry. Lose
// that report and the pane is a healthy idle TUI herdr refuses prompts for
// until the launch record expires minutes later (seen live: a web-launched
// pi, every prompt 500). The raw channel is never gated, so paste the prompt
// straight into the composer: the turn it starts makes the extension report
// `working` from inside, which clears the flag for every later prompt.
async function promptRaw(paneId, text) {
  let a = null;
  try {
    const r = await rpc('agent.get', { target: paneId });
    a = r.agent ?? r;
  } catch {}
  if (!a?.launch_pending || !a.screen_detection_skipped || a.agent_status !== 'idle') return false;
  await rpc('pane.send_text', { pane_id: paneId, text: `\x1b[200~${text}\x1b[201~` });
  await new Promise((r) => setTimeout(r, 150));
  await rpc('pane.send_keys', { pane_id: paneId, keys: ['enter'] });
  console.error(`prompt pasted raw into ${paneId}: ${a.agent} still launch_pending`);
  return true;
}

// A composer send while pi sits in an extension's text box (ask-gate's "why
// not?"): agent.prompt is refused on a blocked pane, so paste it into the box.
// One line — Enter submits the box, and a newline would too.
async function answerPiInput(paneId, text) {
  if (roster.agents.find((x) => x.paneId === paneId)?.agent !== 'pi') return false;
  if (!isPiInputDialog(await readScreen(paneId))) return false;
  const line = text.replace(/\s+/g, ' ').trim();
  await rpc('pane.send_text', { pane_id: paneId, text: `\x1b[200~${line}\x1b[201~` });
  await new Promise((r) => setTimeout(r, 150));
  await rpc('pane.send_keys', { pane_id: paneId, keys: ['enter'] });
  return true;
}

// ---------- file viewer ----------
// Read-only peek at files on this machine for the web UI's file overlay.
// Same trust boundary as the rest of the API — the token already gates a UI
// that can ask an agent to read anything — so no path jail, just no writes.

const TEXT_MAX = 512 * 1024;
// Also listed for the agent in docs/agent-context.md — update both.
const IMG_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.bmp': 'image/bmp',
};
const VIDEO_MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
};
const AUDIO_MIME = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.flac': 'audio/flac', '.opus': 'audio/ogg',
};

function resolveUserPath(url) {
  const p = url.searchParams.get('path');
  if (!p) throw httpErr(400, 'path required');
  const home = os.homedir();
  const untilde = (s) => s.replace(/^~(?=\/|$)/, home);
  const target = path.resolve(untilde(url.searchParams.get('cwd') || home), untilde(p));
  // same answer as a missing file: the jail doesn't confirm what exists
  if (!demoAllowed(target)) throw httpErr(404, 'no such file');
  return target;
}

function fsErr(e) {
  if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return httpErr(404, 'no such file');
  if (e?.code === 'EACCES' || e?.code === 'EPERM') return httpErr(403, 'permission denied');
  return e;
}

const DIR_MAX = 1000;
const nameCmp = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });

// Folders first (unless `folders=mix`), then by `sort` (name | kind | size |
// mtime). Sorting happens before the clip, so the newest 1000 of a
// 6000-render ComfyUI output folder are the newest 1000, not the
// alphabetically-first 1000. Only a size/date sort pays for stat-ing every
// entry; a name or kind sort stats just the rows it sends.
// `desc` unset → the natural direction: A→Z, biggest first, newest first.
async function listDir(dir, ents, sort, desc, folders) {
  const statOf = async (name) => {
    const p = path.join(dir, name);
    // a dangling symlink still gets a row, dated by the link itself
    const st = await fsp.stat(p).catch(() => fsp.lstat(p).catch(() => null));
    return st ? { size: st.size, mtime: st.mtimeMs } : { size: 0, mtime: 0 };
  };
  // in slices: a date sort on a 50k-file render folder would otherwise queue
  // 50k stats on libuv's four threads and stall every pane's tail behind them
  const statAll = async (rows) => {
    const out = [];
    for (let i = 0; i < rows.length; i += 256) {
      out.push(...(await Promise.all(rows.slice(i, i + 256).map(async (r) => ({ ...r, ...(await statOf(r.name)) })))));
    }
    return out;
  };
  const key = ['kind', 'size', 'mtime'].includes(sort) ? sort : 'name';
  const dirsFirst = folders !== 'mix';
  let rows = ents.map((d) => ({ name: d.name, dir: d.isDirectory() }));
  if (key === 'size' || key === 'mtime') rows = await statAll(rows);
  const sign = (desc == null || desc === '' ? key === 'size' || key === 'mtime' : desc === '1') ? -1 : 1;
  const cmp = {
    name: nameCmp,
    kind: (a, b) => kindRank(a) - kindRank(b) || extCmp(a, b) || nameCmp(a, b),
    size: (a, b) => a.size - b.size || nameCmp(a, b),
    mtime: (a, b) => a.mtime - b.mtime || nameCmp(a, b),
  }[key];
  rows.sort((a, b) => {
    // a folder's size is its inode, not its contents — under a size sort
    // folders keep to themselves (after the files when mixed), A→Z either way
    if (a.dir !== b.dir && (dirsFirst || key === 'size')) return (dirsFirst ? 1 : -1) * (Number(b.dir) - Number(a.dir));
    if (a.dir && b.dir && key === 'size') return nameCmp(a, b);
    return sign * cmp(a, b);
  });
  rows = rows.slice(0, DIR_MAX);
  if (key === 'name' || key === 'kind') rows = await statAll(rows);
  return rows;
}

// kind order: folders, images, video, audio, everything else (by extension,
// extensionless last)
const extOf = (r) => (r.dir ? '' : path.extname(r.name).toLowerCase());
function kindRank(r) {
  if (r.dir) return 0;
  const ext = extOf(r);
  return IMG_MIME[ext] ? 1 : VIDEO_MIME[ext] ? 2 : AUDIO_MIME[ext] ? 3 : ext ? 4 : 5;
}
const extCmp = (a, b) => extOf(a).localeCompare(extOf(b));

async function fileInfo(url) {
  const target = resolveUserPath(url);
  let st;
  try { st = await fsp.stat(target); } catch (e) { throw fsErr(e); }
  const base = { path: target, size: st.size, mtime: st.mtimeMs };
  if (st.isDirectory()) {
    let ents;
    try { ents = await fsp.readdir(target, { withFileTypes: true }); } catch (e) { throw fsErr(e); }
    const q = url.searchParams;
    const entries = await listDir(target, ents, q.get('sort'), q.get('desc'), q.get('folders'));
    return { ...base, kind: 'dir', entries, clipped: ents.length > DIR_MAX };
  }
  if (!st.isFile()) return { ...base, kind: 'special' };
  const ext = path.extname(target).toLowerCase();
  if (IMG_MIME[ext]) return { ...base, kind: 'image' };
  if (VIDEO_MIME[ext]) return { ...base, kind: 'video' };
  if (AUDIO_MIME[ext]) return { ...base, kind: 'audio' };
  let fh;
  try { fh = await fsp.open(target); } catch (e) { throw fsErr(e); }
  try {
    const buf = Buffer.alloc(Math.min(st.size, TEXT_MAX));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (buf.subarray(0, Math.min(bytesRead, 8192)).includes(0)) return { ...base, kind: 'binary' };
    return {
      ...base,
      kind: 'text',
      content: buf.subarray(0, bytesRead).toString('utf8'),
      truncated: st.size > TEXT_MAX,
    };
  } finally {
    await fh.close();
  }
}

// Streams straight off disk and honours a single byte range: iOS Safari
// refuses to play a <video> whose server can't answer `Range: bytes=0-1`
// with a 206, and a Wan render can be well past anything worth buffering.
async function serveRawFile(req, url, res) {
  const target = resolveUserPath(url);
  let st;
  try {
    st = await fsp.stat(target);
    if (!st.isFile()) throw httpErr(422, 'not a regular file');
  } catch (e) {
    throw fsErr(e);
  }
  const ext = path.extname(target).toLowerCase();
  const headers = {
    'content-type': IMG_MIME[ext] ?? VIDEO_MIME[ext] ?? AUDIO_MIME[ext] ?? MIME[ext] ?? 'application/octet-stream',
    'cache-control': 'no-store',
    'accept-ranges': 'bytes',
    // a hostile file (e.g. an svg an agent downloaded) must not script our origin
    'content-security-policy': 'sandbox',
    'x-content-type-options': 'nosniff',
  };
  let start = 0;
  let end = st.size - 1;
  let status = 200;
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (m && (m[1] || m[2])) {
    if (m[1]) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), end);
    } else {
      start = Math.max(0, st.size - Number(m[2])); // suffix: last N bytes
    }
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    status = 206;
    headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['content-length'] = st.size ? end - start + 1 : 0;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !st.size) return res.end();
  const stream = fs.createReadStream(target, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

// ---------- uploads (pasted images) ----------

// Pasted/dropped images land here and the prompt references them by path —
// the agent views them with its own file tools. tmp is fine: pastes are
// ephemeral, and writing into the agent's cwd would dirty worktrees.
const UPLOAD_DIR = path.join(os.tmpdir(), 'herdr-web', 'uploads');
demoAllowDir(UPLOAD_DIR);
const UPLOAD_MAX = 20 * 1024 * 1024;
const UPLOAD_EXT = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt', 'text/markdown': '.md', 'text/x-markdown': '.md',
  'text/csv': '.csv', 'text/html': '.html', 'text/css': '.css',
  'application/json': '.json', 'application/javascript': '.js', 'text/javascript': '.js',
  'application/typescript': '.ts', 'text/typescript': '.ts',
  'application/xml': '.xml', 'text/xml': '.xml',
  'application/zip': '.zip', 'application/gzip': '.gz',
  'application/octet-stream': '.bin',
};

// Pictures lifted out of session files (lib/media.js): a cache, so a sweep
// only costs a re-extract — but the parsed events still name the swept files,
// hence the forget.
demoAllowDir(MEDIA_DIR);
const sweepTranscriptMedia = () => sweepMedia().then((swept) => { if (swept) forgetParsed(); }).catch(() => {});
sweepTranscriptMedia();
setInterval(sweepTranscriptMedia, 24 * 60 * 60 * 1000).unref();

// Pastes are ephemeral but the files never were: without a sweep the dir
// grows without bound on a box that doesn't reboot. A day is plenty — the
// referencing prompt has long been consumed by then.
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
async function sweepUploads() {
  let names;
  try { names = await fsp.readdir(UPLOAD_DIR); } catch { return; }
  const cutoff = Date.now() - UPLOAD_TTL_MS;
  for (const name of names) {
    const file = path.join(UPLOAD_DIR, name);
    try {
      if ((await fsp.stat(file)).mtimeMs < cutoff) await fsp.unlink(file);
    } catch { /* raced another sweep or vanished — fine */ }
  }
}
sweepUploads();

async function saveUpload(req) {
  sweepUploads(); // fire-and-forget; a paste is a rare enough trigger
  const ext = UPLOAD_EXT[(req.headers['content-type'] ?? '').split(';')[0].trim()];
  if (!ext) throw httpErr(415, `content-type must be one of: ${Object.keys(UPLOAD_EXT).join(', ')}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > UPLOAD_MAX) throw httpErr(413, 'image too large (20MB max)');
    chunks.push(chunk);
  }
  if (!size) throw httpErr(400, 'empty body');
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const name = `paste-${stamp}-${randomBytes(4).toString('hex')}${ext}`;
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  const target = path.join(UPLOAD_DIR, name);
  await fsp.writeFile(target, Buffer.concat(chunks));
  return { path: target };
}

// ---------- http ----------

function httpErr(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(body);
}

async function readBody(req) {
  // Concat buffers before decoding: per-chunk toString() mangles a multi-byte
  // UTF-8 sequence that straddles a chunk boundary into U+FFFDs — and since
  // U+FFFD is legal JSON, the corruption sails through parse to the agent.
  //
  // JSON only: a cross-origin <form enctype=text/plain> can carry a JSON-shaped
  // body with the cookie riding along (SameSite=Strict stops other sites, not
  // other ports of this host), and it would parse. Declaring JSON forces a
  // CORS preflight, which the OPTIONS handler answers without the cookie.
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw httpErr(415, 'send application/json');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw httpErr(413, 'body too large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  return body ? JSON.parse(body) : {};
}

function startSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  // a REAL ping event, not an SSE comment: comments never reach EventSource
  // listeners, and proxies (vite dev, tailscale serve) can hold the client
  // side of a dead stream open forever — clients watchdog on this heartbeat
  // (10s keeps their zombie-detection window ~30s worst case)
  const ping = setInterval(() => res.write('event: ping\ndata: {}\n\n'), 10_000);
  res.on('close', () => clearInterval(ping));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

// The static app shell is served WITHOUT auth — it holds no data, and a
// cookie-less device has to be able to load it or the client-side TokenGate
// can never render (the old everything-gated behavior greeted new phones
// with a bare JSON 401). All data lives under /api, which enforces the
// token. A valid ?token= on ANY request upgrades to the year-long cookie —
// that one path serves both ?token=… links and the gate's probe fetch.
function checkAuth(req, res, url, { enforce = true } = {}) {
  if (!TOKEN) return true;
  const qtok = url.searchParams.get('token');
  const cookie = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith('hw_token='));
  if (tokenEq(qtok, TOKEN)) {
    res.setHeader('set-cookie', `hw_token=${TOKEN}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`);
    return true;
  }
  if (tokenEq(cookie?.slice('hw_token='.length), TOKEN)) return true;
  if (enforce) sendJson(res, 401, { error: 'missing/bad token — open /?token=… or paste it into the gate' });
  return false;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  // failures only — enough to debug "my phone shows an error" without
  // access-log noise. UA + cookie-presence answer the usual questions
  // (which device, is it enrolled) without logging any secret.
  res.on('finish', () => {
    if (res.statusCode < 400) return;
    const ua = (req.headers['user-agent'] ?? '?').slice(0, 60);
    const cookie = (req.headers.cookie ?? '').includes('hw_token=') ? 'cookie' : 'no-cookie';
    console.warn(`${res.statusCode} ${req.method} ${url.pathname} [${cookie}] ${ua}`);
  });
  try {
    const seg = url.pathname.split('/').filter(Boolean); // ['api','agent','w1:p1','stream']
    if (!hostAllowed(req)) {
      return sendJson(res, 421, {
        error: `herdr-web doesn't answer to "${req.headers.host}" without a token — reach it by its own name/address, set HERDR_WEB_TOKEN, or add --allow-host ${req.headers.host}`,
      });
    }

    // The clickable enrolment link: an https URL (terminals and chat apps
    // link those; capra:// they don't) that bounces into the app. Token
    // required — it's the token that gets handed over.
    if (req.method === 'GET' && url.pathname === '/link') {
      if (!checkAuth(req, res, url)) return;
      return serveLinkPage(res);
    }
    if (seg[0] !== 'api') {
      checkAuth(req, res, url, { enforce: false }); // ?token= links still enroll the cookie
      return await serveStatic(url.pathname, res);
    }
    // A multi-host web client runs from ONE server's origin and talks to the
    // others cross-origin. Open CORS is safe ONLY with a token: the cookie is
    // SameSite=Strict so it never rides along, and every cross-origin call
    // has to carry ?token= — the same gate as any other caller. Tokenless
    // (loopback default, --insecure) there is no gate, so ACAO:* would let any
    // page the browser has open read /api/file?path=~/.ssh/… — stay silent and
    // let the browser's same-origin policy do its job. Multi-host fan-out
    // always runs with tokens, so nothing legitimate loses access.
    if (req.headers.origin && TOKEN) {
      res.setHeader('access-control-allow-origin', '*');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'access-control-max-age': '86400',
        });
        return res.end();
      }
    }
    if (!checkAuth(req, res, url)) return;

    // Identity: what a multi-host client labels this server, and the one-tap
    // capra:// enrolment link (the caller already holds the token it embeds).
    if (req.method === 'GET' && seg[1] === 'whoami' && !seg[2]) {
      return sendJson(res, 200, { host: HOSTNAME, publicUrl: PUBLIC_URL, build: BUILD, bootedAt: BOOTED_AT });
    }
    if (req.method === 'GET' && seg[1] === 'link' && !seg[2]) {
      return sendJson(res, 200, {
        host: HOSTNAME,
        server: PUBLIC_URL,
        link: capraLink({ server: PUBLIC_URL, token: TOKEN, name: HOSTNAME }),
        // the same thing as something you can click or message
        openUrl: TOKEN ? `${PUBLIC_URL}/link?token=${encodeURIComponent(TOKEN)}` : `${PUBLIC_URL}/link`,
      });
    }

    if (req.method === 'POST' && seg[1] === 'workspace' && seg[2] && seg[3]) {
      const workspaceId = decodeURIComponent(seg[2]);
      if (DEMO && !roster.workspaces.some((w) => w.workspaceId === workspaceId)) throw httpErr(404, 'not found');
      if (seg[3] === 'rename') {
        const { name } = await readBody(req);
        const label = String(name ?? '').trim();
        if (!label) throw httpErr(400, 'empty name');
        await rpc('workspace.rename', { workspace_id: workspaceId, label });
        refreshRoster();
        return sendJson(res, 200, { ok: true, label });
      }
      if (seg[3] === 'close') {
        for (const a of roster.agents) if (a.workspaceId === workspaceId) pinnedSessions.delete(a.paneId);
        await rpc('workspace.close', { workspace_id: workspaceId });
        refreshRoster();
        return sendJson(res, 200, { ok: true });
      }
    }

    // Other herdr-web servers this one's WEB client should fan out to
    // (<state>/peers.json: [{id, name, baseUrl, token}]). Capra keeps its own
    // registry; the browser has nowhere to enrol one, so the primary says.
    if (req.method === 'GET' && seg[1] === 'peers' && !seg[2]) {
      let peers = [];
      try { peers = JSON.parse(await fsp.readFile(path.join(signalsStateDir(), 'peers.json'), 'utf8')); } catch {}
      return sendJson(res, 200, { peers: Array.isArray(peers) ? peers : [] });
    }

    if (req.method === 'GET' && seg[1] === 'roster' && !seg[2]) {
      return sendJson(res, 200, roster);
    }
    // pull-to-refresh: re-snapshot herdr now instead of serving the cache
    // (doRefreshRoster also pushes the result down every open stream)
    if (req.method === 'POST' && seg[1] === 'roster' && seg[2] === 'refresh') {
      await refreshRoster();
      return sendJson(res, 200, roster);
    }
    if (req.method === 'GET' && seg[1] === 'roster' && seg[2] === 'stream') {
      startSse(res);
      res.write(`event: roster\ndata: ${JSON.stringify(roster)}\n\n`);
      rosterClients.add(res);
      res.on('close', () => rosterClients.delete(res));
      return;
    }

    // Signals: probes → store → this. Snapshot, stream, actions, and the
    // push door (the job-reporter convention: any script can report in).
    if (seg[1] === 'signals') {
      if (req.method === 'GET' && !seg[2]) return sendJson(res, 200, signalStore.snapshot());
      if (req.method === 'GET' && seg[2] === 'stream') {
        startSse(res);
        res.write(`event: signals\ndata: ${JSON.stringify(signalStore.snapshot())}\n\n`);
        signalStore.clients.add(res);
        res.on('close', () => signalStore.clients.delete(res));
        return;
      }
      if (req.method === 'POST' && seg[2] === 'act') {
        const { key, action, body } = await readBody(req);
        try {
          return sendJson(res, 200, await signalRunner.act(String(key ?? ''), String(action ?? ''), body));
        } catch (e) {
          throw httpErr(e.status ?? 502, e.message);
        }
      }
      if (req.method === 'POST' && !seg[2]) {
        const b = await readBody(req);
        const key = String(b?.key ?? '');
        if (!/^[a-z0-9_-]{1,24}:[^\s]{1,120}$/.test(key)) throw httpErr(400, 'key must look like source:thing');
        // a probe's rows are the probe's: a push may not overwrite or delete them
        if (signalStore.owned(key)) throw httpErr(409, `${key.split(':')[0]}: belongs to a probe; push under another prefix`);
        if (b.delete) {
          signalStore.drop(key);
          signalStore.broadcast([key]);
          return sendJson(res, 200, { ok: true, deleted: key });
        }
        // a ttl that isn't a number ("1h") must not become NaN: the sweeper would never collect it
        const ttlS = Number(b.ttl ?? 600);
        const ttl = Math.min(Math.max(Number.isFinite(ttlS) ? ttlS : 600, 5), 7 * 86_400) * 1000;
        const rec = {
          key,
          source: 'push',
          kind: ['gauge', 'job', 'list', 'text'].includes(b.kind) ? b.kind : 'text',
          title: String(b.title ?? key.split(':').slice(1).join(':')).slice(0, 80),
          state: String(b.state ?? 'ok'),
          host: String(b.host ?? ''),
          detail: b.detail == null ? '' : String(b.detail).slice(0, 400),
          value: typeof b.value === 'number' ? b.value : undefined,
          unit: b.unit ? String(b.unit).slice(0, 8) : undefined,
          done: typeof b.done === 'number' ? b.done : undefined,
          total: typeof b.total === 'number' ? b.total : undefined,
          pct: typeof b.pct === 'number' ? b.pct : (typeof b.done === 'number' && b.total ? Math.round((b.done / b.total) * 100) : undefined),
          eta: typeof b.eta === 'number' ? b.eta : undefined,
          href: b.href ? String(b.href).slice(0, 400) : undefined,
          items: Array.isArray(b.items) ? b.items.filter((i) => i && typeof i === 'object' && typeof i.label === 'string').slice(0, 40) : undefined,
          attach: b.attach && typeof b.attach === 'object' ? { cwd: typeof b.attach.cwd === 'string' ? b.attach.cwd : undefined, paneId: typeof b.attach.paneId === 'string' ? b.attach.paneId : undefined } : undefined,
          // a tracker's face: the block spec an overseer composed for it
          // (shared/src/types.ts Face); opaque here, bounded in size
          face: b.face && typeof b.face === 'object' && JSON.stringify(b.face).length <= 12_000 ? b.face : undefined,
          expiresAt: Date.now() + ttl,
        };
        signalStore.put(rec);
        signalStore.broadcast([key]);
        return sendJson(res, 200, { ok: true, key, expiresAt: rec.expiresAt });
      }
    }

    if (req.method === 'GET' && seg[1] === 'file' && !seg[2]) {
      return sendJson(res, 200, await fileInfo(url));
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && seg[1] === 'file' && seg[2] === 'raw') {
      return await serveRawFile(req, url, res);
    }

    if (req.method === 'POST' && seg[1] === 'upload' && !seg[2]) {
      return sendJson(res, 200, await saveUpload(req));
    }

    if (seg[1] === 'places' && !seg[2]) {
      if (req.method === 'GET') {
        const pl = await places(url.searchParams.get('cwd'));
        if (DEMO) {
          if (!demoAllowed(pl.home)) pl.home = DEMO_ROOTS[0];
          pl.pins = (pl.pins ?? []).filter((x) => demoAllowed(typeof x === 'string' ? x : x?.path));
        }
        return sendJson(res, 200, pl);
      }
      if (req.method === 'PUT') return sendJson(res, 200, { pins: await savePins((await readBody(req))?.pins) });
    }
    if (seg[1] === 'prefs' && !seg[2]) {
      if (req.method === 'GET') return sendJson(res, 200, { prefs: await loadPrefs() });
      if (req.method === 'PUT') return sendJson(res, 200, { prefs: await savePrefs(await readBody(req)) });
    }

    if (req.method === 'GET' && seg[1] === 'kinds' && !seg[2]) {
      return sendJson(res, 200, { kinds: await listKinds() });
    }
    if (req.method === 'GET' && seg[1] === 'projects' && !seg[2]) {
      return sendJson(res, 200, { projects: await listProjects() });
    }
    if (req.method === 'GET' && seg[1] === 'sessions' && !seg[2]) {
      const cwd = url.searchParams.get('cwd');
      if (!cwd) throw httpErr(400, 'cwd required');
      const kind = url.searchParams.get('kind') ?? 'claude';
      // demo: claude history comes from the clean CLAUDE_CONFIG_DIR; the
      // other harnesses have no such switch, so their past stays shut
      const sessions = DEMO && (kind !== 'claude' || !demoAllowed(cwd))
        ? []
        : await listSessions(kind, cwd.replace(/^~(?=\/|$)/, os.homedir()));
      // a session already bound to a live pane must not be resumed twice —
      // hand the client the pane instead so "resume" becomes "jump to it"
      for (const s of sessions) {
        s.livePaneId = roster.agents.find((a) => a.sessionId === s.sessionId || a.continuedFrom === s.sessionId)?.paneId ?? null;
      }
      return sendJson(res, 200, { sessions });
    }
    if (req.method === 'GET' && seg[1] === 'worktrees' && !seg[2]) {
      const cwd = url.searchParams.get('cwd');
      if (!cwd) throw httpErr(400, 'cwd required');
      if (!demoAllowed(cwd)) throw httpErr(404, 'not found');
      try {
        return sendJson(res, 200, await listWorktrees(cwd.replace(/^~(?=\/|$)/, os.homedir())));
      } catch (e) {
        throw httpErr(422, String(e.message ?? e));
      }
    }
    if (req.method === 'POST' && seg[1] === 'chats' && !seg[2]) {
      const body = await readBody(req);
      if (body.args !== undefined
        && !(Array.isArray(body.args) && body.args.every((s) => typeof s === 'string'))) {
        throw httpErr(400, 'args: string[]');
      }
      return sendJson(res, 200, await createChat(body));
    }

    if (seg[1] === 'push') {
      if (req.method === 'GET' && seg[2] === 'pubkey') {
        return sendJson(res, 200, { key: pushStore.vapid.publicKey });
      }
      if (req.method === 'POST' && seg[2] === 'subscribe') {
        const { subscription } = await readBody(req);
        if (!subscription?.endpoint || !subscription?.keys?.p256dh) {
          throw httpErr(400, 'subscription required');
        }
        await pushStore.add(subscription);
        return sendJson(res, 200, { ok: true, devices: pushStore.subs.size });
      }
      if (req.method === 'POST' && seg[2] === 'unsubscribe') {
        const { endpoint } = await readBody(req);
        if (!endpoint) throw httpErr(400, 'endpoint required');
        await pushStore.remove(endpoint);
        return sendJson(res, 200, { ok: true, devices: pushStore.subs.size });
      }
      if (req.method === 'POST' && seg[2] === 'test') {
        const when = new Date().toLocaleTimeString();
        const results = await pushStore.broadcast({
          type: 'test',
          force: true,
          title: 'herdr-web test',
          body: `push ok 🐑 ${when}`,
          tag: 'test',
          renotify: true,
        }, { topic: `test-${Date.now()}`, ttl: 300 });
        return sendJson(res, 200, { ok: true, devices: pushStore.subs.size, results });
      }
    }

    // Panes as panes, agent or not: split a terminal off one, close a plain
    // terminal. The terminal's stream is the WebSocket (/api/term/<pane>,
    // see serveTerminal). Not in the demo jail: a shell is outside the roots.
    if (req.method === 'POST' && seg[1] === 'pane' && seg[2] && seg[3]) {
      if (DEMO) throw httpErr(404, 'not found');
      const paneId = decodeURIComponent(seg[2]);
      if (seg[3] === 'split') {
        const { direction } = await readBody(req);
        if (direction !== 'right' && direction !== 'down') throw httpErr(400, 'direction must be right or down');
        const from = (await rpc('pane.get', { pane_id: paneId })).pane;
        const cwd = from?.foreground_cwd ?? from?.cwd;
        // focus stays where the TUI has it: the split is the browser's doing
        const made = await rpc('pane.split', { target_pane_id: paneId, direction, focus: false, ...(cwd ? { cwd } : {}) });
        await refreshRoster();
        return sendJson(res, 200, { paneId: made.pane.pane_id });
      }
      if (seg[3] === 'close') {
        // agents close through /api/agent/<pane>/close, which also drops their session pin
        if (roster.agents.some((a) => a.paneId === paneId)) throw httpErr(409, 'that pane runs an agent: close the agent');
        await rpc('pane.close', { pane_id: paneId });
        refreshRoster();
        return sendJson(res, 200, { ok: true });
      }
    }

    if (seg[1] === 'agent' && seg[2]) {
      const paneId = decodeURIComponent(seg[2]);
      const action = seg[3];
      // demo jail: a pane that isn't on the (filtered) roster doesn't exist
      if (DEMO && !roster.agents.some((a) => a.paneId === paneId)) throw httpErr(404, 'not found');

      if (req.method === 'GET' && action === 'transcript') {
        const { adapter, session } = await resolveAgent(paneId, { optional: true });
        if (!session) {
          // fresh session: no jsonl until the first message — not an error
          return sendJson(res, 200, { events: [], offset: 0, pending: true, sessionId: null });
        }
        const { events: all, offset } = await readEventsCached(adapter, session.file);
        // ?tail=N → the newest N (turn-aligned); ?end=I pages further back.
        // `start` tells the client how many older events it can still ask for.
        const tail = Number(url.searchParams.get('tail') ?? 0);
        const end = Number(url.searchParams.get('end') ?? 0);
        const { events: win, start, total } = windowEvents(trimEvents(all), tail, end);
        // ?lite=1: the watch polls this every few seconds — no tool output
        const events = url.searchParams.get('lite') === '1' ? liteEvents(win) : win;
        return sendJson(res, 200, { events, offset, start, total, file: session.file, sessionId: session.sessionId });
      }

      if (req.method === 'GET' && action === 'stream') {
        const { adapter, session } = await resolveAgent(paneId, { optional: true });
        let offset = Number(url.searchParams.get('offset') ?? 0);
        let tail; // bytes before `offset`, so a rewind-then-regrow reads as a reset
        let ticks = 0;
        let resetSent = false; // the client reloads on reset — say it once
        // what herdr said this pane was running when we opened. pi/codex /new
        // moves that to a file that won't exist until its first message —
        // re-resolving can't see the switch, so watch the report itself.
        // (vs. the value at open, not the resolved file: can't reset-loop)
        const reportedAtOpen = reportedSessions.get(paneId);
        startSse(res);
        // ?session= says which session file the client's offset belongs to.
        // A pane that /clear'd, /resume'd or got parked while the client was
        // away is on a different file now: its bytes past the offset are a
        // different conversation, not this one's tail — reload, don't append.
        const expectSession = url.searchParams.get('session');
        if (expectSession && expectSession !== (session?.sessionId ?? '')) {
          resetSent = true;
          res.write('event: reset\ndata: {}\n\n');
          return;
        }
        const tick = async () => {
          if (resetSent) return;
          if (reportedSessions.get(paneId) !== reportedAtOpen) {
            resetSent = true;
            res.write('event: reset\ndata: {}\n\n');
            return;
          }
          // A fresh agent's session file may not exist (or not win
          // correlation) until it has content — re-resolve periodically and
          // tell the client to reload if the binding changed. When we started
          // with no session at all, check every tick so the first message
          // brings the transcript up promptly.
          if (!session || ticks++ % 5 === 4) {
            const now = await resolveAgent(paneId, { optional: true }).catch(() => null);
            if (now?.session && now.session.file !== session?.file) {
              resetSent = true;
              res.write('event: reset\ndata: {}\n\n');
              return;
            }
          }
          if (session) {
            const r = await readEvents(adapter, session.file, offset, { tail });
            if (r.reset) {
              // the file shrank (rewind/compaction rewrote it) — replaying
              // from 0 would duplicate the whole transcript; reload instead
              resetSent = true;
              res.write('event: reset\ndata: {}\n\n');
              return;
            }
            offset = r.offset;
            tail = r.tail;
            if (r.events.length) {
              res.write(`event: events\ndata: ${JSON.stringify(trimEvents(r.events))}\n\n`);
              // where the client can resume from later without a reload
              res.write(`event: offset\ndata: ${offset}\n\n`);
            }
          }
        };
        // don't let a slow read overlap the next tick — two concurrent reads
        // from the same offset would emit every event twice
        let running = false;
        const timer = setInterval(() => {
          if (running) return;
          running = true;
          tick().catch(() => {}).finally(() => { running = false; });
        }, 700);
        res.on('close', () => clearInterval(timer));
        // the client may have gone while resolveAgent was awaited: 'close'
        // already fired then, and nothing else would ever stop this timer
        if (res.destroyed || req.destroyed) clearInterval(timer);
        return;
      }

      if (req.method === 'GET' && action === 'screen') {
        // mode piggybacks so LiveTail's poll keeps the chip live for free
        const text = await readScreen(paneId);
        return sendJson(res, 200, { text, mode: parseMode(text) });
      }

      if (action === 'mode') {
        const a = roster.agents.find((x) => x.paneId === paneId);
        if (a && a.agent !== 'claude') throw httpErr(422, `no permission modes for "${a.agent}"`);
        if (req.method === 'GET') {
          return sendJson(res, 200, { mode: parseMode(await readScreen(paneId)) });
        }
        if (req.method === 'POST') {
          const { mode } = await readBody(req);
          if (!MODES.includes(mode)) throw httpErr(400, `mode: one of ${MODES.join(', ')}`);
          try {
            return sendJson(res, 200, { ok: true, mode: await setMode(paneId, mode) });
          } catch (e) {
            if (e.status === 409) {
              return sendJson(res, 409, { error: String(e.message ?? e), mode: e.mode ?? null });
            }
            throw e;
          }
        }
      }

      if (action === 'rewind') {
        const a = roster.agents.find((x) => x.paneId === paneId);
        if (a && a.agent !== 'claude') throw httpErr(422, `no rewind for "${a.agent}"`);
        if (req.method === 'GET') {
          return sendJson(res, 200, parseRewindScreen(await readScreen(paneId)) ?? { step: 'closed' });
        }
        if (req.method === 'POST') {
          const { op, index, option } = await readBody(req);
          try {
            return sendJson(res, 200, await rewindOp(paneId, { op, index, option }));
          } catch (e) {
            if (e.status === 409) return sendJson(res, 409, { error: String(e.message ?? e) });
            throw e;
          }
        }
      }

      if (req.method === 'GET' && action === 'blocked-context') {
        return sendJson(res, 200, await blockedContext(paneId));
      }

      // Answer a menu with keystrokes, but only after verifying the screen
      // still shows what the client thinks it's answering. `option`/`feedback`
      // answer by cursor navigation instead of digits — required for menus
      // with a free-text row (the plan prompt), safe for any ❯ menu.
      if (req.method === 'POST' && action === 'answer') return await onePerPane(paneId, async () => {
        const { keys, expect, option, feedback, submit, prompt } = await readBody(req);
        const kind = roster.agents.find((x) => x.paneId === paneId)?.agent;
        // the card was drawn for one prompt (a permission, a question of a
        // form): refuse if another is up now. `stale` tells the client its
        // card is merely behind — redraw it, the raw keys aren't needed.
        if (typeof prompt === 'string' && prompt) {
          const now = await blockedContext(paneId).catch(() => null);
          if (now?.prompt !== prompt) return sendJson(res, 409, { error: 'screen changed', stale: true, screen: await readScreen(paneId) });
        }
        if (submit !== undefined) {
          if (submit !== true) throw httpErr(400, 'submit: true');
          const ok = await submitMultiSelect(paneId, kind);
          if (!ok) return sendJson(res, 409, { error: 'screen changed', screen: await readScreen(paneId) });
          if (dialogWatch.has(paneId)) setTimeout(() => refreshRoster(), 400);
          return sendJson(res, 200, { ok: true });
        }
        if (option != null || feedback != null) {
          if (option != null && !Number.isInteger(option)) throw httpErr(400, 'option: integer');
          if (feedback != null && typeof feedback !== 'string') throw httpErr(400, 'feedback: string');
          const ok = await answerByNav(paneId, { option, feedback, kind });
          if (!ok) return sendJson(res, 409, { error: 'screen changed', screen: await readScreen(paneId) });
          // herdr never saw a watched confirm as blocked, so no event will
          // say it's gone — re-read now instead of at the next poll
          if (dialogWatch.has(paneId)) setTimeout(() => refreshRoster(), 400);
          return sendJson(res, 200, { ok: true });
        }
        if (!Array.isArray(keys) || !keys.length) throw httpErr(400, 'keys: string[]');
        if (expect) {
          const screen = await readScreen(paneId);
          if (!screen.includes(expect)) {
            return sendJson(res, 409, { error: 'screen changed', screen });
          }
        }
        // unnumbered cursor menus (claude's folder-trust prompt, pi's select)
        // ignore digits — the permission card and older clients still send
        // one; steer it through cursor nav instead of dropping the tap
        if (keys.length === 1 && /^[1-9]$/.test(keys[0])
          && parseMenuFor(kind, await readScreen(paneId))?.nav) {
          const ok = await answerByNav(paneId, { option: +keys[0], kind });
          if (!ok) return sendJson(res, 409, { error: 'screen changed', screen: await readScreen(paneId) });
          return sendJson(res, 200, { ok: true });
        }
        await agentRpc('agent.send_keys', { target: paneId, keys });
        if (dialogWatch.has(paneId)) setTimeout(() => refreshRoster(), 400);
        return sendJson(res, 200, { ok: true });
      });

      // Management verbs the TUI has and the clients lacked (2026-10-20).
      // Rename mirrors what spawn does: the tab gets the text verbatim, the
      // agent the cleaned form — chipName() prefers the agent's label.
      if (req.method === 'POST' && action === 'nsfw') {
        const { on } = await readBody(req);
        if (typeof on !== 'boolean') throw httpErr(400, 'on: true | false');
        // the roster's own binding, so the flag lands on the session it shows
        const session = lastSessions.get(paneId) ?? null;
        await nsfw.set(paneId, session?.sessionId ?? null, session?.continuedFrom ?? null, on);
        // a refresh already under way read the old flag: let it land, then go again
        await refreshInFlight?.catch(() => {});
        await refreshRoster();
        return sendJson(res, 200, { ok: true, nsfw: on });
      }

      if (req.method === 'POST' && action === 'rename') {
        const { name } = await readBody(req);
        const label = String(name ?? '').trim();
        if (!label) throw httpErr(400, 'empty name');
        const a = roster.agents.find((x) => x.paneId === paneId);
        if (a?.tabId) await rpc('tab.rename', { tab_id: a.tabId, label });
        await rpc('agent.rename', { target: paneId, name: cleanAgentName(label) || null });
        refreshRoster();
        return sendJson(res, 200, { ok: true, label });
      }
      if (req.method === 'POST' && action === 'close') {
        pinnedSessions.delete(paneId);
        await rpc('pane.close', { pane_id: paneId });
        refreshRoster();
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'POST' && action === 'prompt') {
        const { text } = await readBody(req);
        if (!text?.trim()) throw httpErr(400, 'empty prompt');
        // a fullscreen viewer left open on the pane would eat the prompt
        await dismissOverlay(paneId, roster.agents.find((x) => x.paneId === paneId)?.agent);
        try {
          await agentRpc('agent.prompt', { target: paneId, text });
          verifyPromptLanded(paneId, text); // fire-and-forget — don't hold the response
        } catch (e) {
          const raw = isNotReady(e) ? await promptRaw(paneId, text) : await answerPiInput(paneId, text);
          if (!raw) throw e;
        }
        // a session switch is only visible in herdr's report — pick it up now
        // so open streams reset in ~1s instead of at the next roster poll
        if (/^\/(new|clear)$/.test(text.trim())) {
          for (const ms of [600, 1500, 3000]) setTimeout(() => refreshRoster(), ms);
        }
        const kind = roster.agents.find((x) => x.paneId === paneId)?.agent;
        if (CONFIRMING_COMMANDS[kind]?.test(text.trim())) {
          dialogWatch.set(paneId, Date.now());
          for (const ms of [700, 1500, 3000, DIALOG_GRACE_MS + 500]) setTimeout(() => refreshRoster(), ms);
        }
        return sendJson(res, 200, { ok: true });
      }

      // Interrupt the turn, photographing the pane first: claude never
      // persists the in-flight message to the session file on abort, so the
      // screen is the only place that text exists. Capture is best-effort —
      // the Esc goes regardless.
      if (req.method === 'POST' && action === 'interrupt') {
        const { prompt } = await readBody(req);
        let salvage = null;
        try {
          const r = await rpc('agent.read', {
            target: paneId, source: 'recent_unwrapped', lines: 400, format: 'text',
          });
          salvage = trimSalvage(r.read?.text ?? '', prompt);
        } catch {}
        await agentRpc('agent.send_keys', { target: paneId, keys: ['Escape'] });
        // Esc-time on this machine's clock — the same clock that stamps the
        // session file, so the client can sort the cut marker among events
        return sendJson(res, 200, { ok: true, salvage, at: Date.now() });
      }

      if (req.method === 'POST' && action === 'keys') {
        const { keys } = await readBody(req);
        if (!Array.isArray(keys) || !keys.length) throw httpErr(400, 'keys: string[]');
        await agentRpc('agent.send_keys', { target: paneId, keys });
        return sendJson(res, 200, { ok: true });
      }
    }

    throw httpErr(404, 'not found');
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.status ?? 500, { error: String(e.message ?? e) });
    else res.end();
  }
});

function serveLinkPage(res) {
  const link = capraLink({ server: PUBLIC_URL, token: TOKEN, name: HOSTNAME });
  const esc = (x) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(HOSTNAME)} → Capra</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0f12;color:#dfe6ee;font:17px/1.5 -apple-system,system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box}
a.btn{display:inline-block;margin:18px 0;padding:16px 28px;border-radius:14px;background:#5fe3d4;color:#06201d;font-weight:700;font-size:20px;text-decoration:none}
small{color:#8a97a5;display:block;max-width:34ch;margin:0 auto}code{word-break:break-all;color:#8a97a5;font-size:12px}</style>
<div><h1 style="margin:0 0 4px;font-size:22px">${esc(HOSTNAME)}</h1><small>${esc(PUBLIC_URL)}</small>
<a class="btn" href="${esc(link)}">Open in Capra</a>
<small>Adds this host to the app, or refreshes its token if it's already there. Opening automatically…</small>
<p><code>${esc(link)}</code></p></div>
<script>setTimeout(function(){location.href=${JSON.stringify(link)}},400)</script>`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}

async function serveStatic(pathname, res) {
  let rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return sendJson(res, 404, { error: 'not found' });
  try {
    const body = await fsp.readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(body);
  } catch {
    sendJson(res, 404, { error: 'not found' });
  }
}

signalRunner.loadProbes().then((ids) => {
  signalRunner.start();
  console.log(`  signals: ${ids.join(' ')} (config ${signalsConfigPath()})`);
});
// ---------- terminals: a pane's raw stream over a WebSocket (lib/term.js) ----------
//
//   GET /api/term/<pane>?cols=&rows=[&takeover=1]   (Upgrade: websocket)
//   server -> client  binary: terminal output, for xterm.js to write
//                     text:   {t:'open'} | {t:'end', reason, message}
//   client -> server  binary: input bytes (keys, paste)
//                     text:   {t:'r', c, r} resize | {t:'w', n, x, y} wheel, n lines (up > 0)
//                             at cell x,y (1-based, for a program that takes the wheel)
//
// Each socket is one `herdr terminal attach`: herdr allows one attached client
// per terminal, so a second browser has to ask (takeover=1) and the first is
// told it was displaced ('taken') instead of the two fighting over the size.
const TERM_FRAME_MAX = 1 << 20; // a paste; anything bigger is not a keyboard
// a browser that stops reading must not buffer a busy pane into our heap
const TERM_BACKLOG_MAX = 8 << 20;

// The HTTP gate, for an upgrade. One thing is different: WebSockets are not
// bound by the same-origin policy, so any page the browser has open could
// connect here and ride the cookie (or, tokenless, nothing at all) into a
// shell. A browser always sends Origin on a handshake: it must be this very
// host, unless the caller proves itself with ?token= (multi-host fan-out).
function upgradeRefusal(req, url) {
  if (!hostAllowed(req)) return [421, 'Misdirected Request'];
  const byQuery = !!TOKEN && tokenEq(url.searchParams.get('token'), TOKEN);
  if (TOKEN && !byQuery) {
    const cookie = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith('hw_token='));
    if (!tokenEq(cookie?.slice('hw_token='.length), TOKEN)) return [401, 'Unauthorized'];
  }
  const origin = req.headers.origin;
  if (origin && !byQuery) {
    let host = null;
    try { host = new URL(origin).host; } catch {}
    if (!host || host.toLowerCase() !== String(req.headers.host ?? '').toLowerCase()) return [403, 'Forbidden'];
  }
  return null;
}

server.on('upgrade', (req, socket, head) => {
  const refuse = ([code, text]) => {
    console.warn(`${code} UPGRADE ${req.url?.split('?')[0]}`);
    socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { return refuse([400, 'Bad Request']); }
  const seg = url.pathname.split('/').filter(Boolean);
  if (seg[0] !== 'api' || seg[1] !== 'term' || !seg[2] || seg[3] || DEMO) return refuse([404, 'Not Found']);
  const no = upgradeRefusal(req, url);
  if (no) return refuse(no);
  let paneId;
  try { paneId = decodeURIComponent(seg[2]); } catch { return refuse([400, 'Bad Request']); }
  const ws = acceptWebSocket(req, socket, head, { maxPayload: TERM_FRAME_MAX });
  if (ws) void serveTerminal(ws, paneId, url);
});

// An attach passes the client's bytes to the program as they come, and herdr
// does not tell the client when the program switches its cursor keys to
// application mode (less, vim, man): xterm.js would keep sending `CSI B` to a
// program listening for `SS3 B`. A lone cursor key therefore goes by NAME
// through the API, and herdr encodes it for the mode the program is in.
const CURSOR_KEYS = { A: 'Up', B: 'Down', C: 'Right', D: 'Left', H: 'Home', F: 'End' };
const CURSOR_RUN = /^(?:\x1b\[[ABCDHF])+$/;
// Agents whose alternate-screen TUI takes mouse wheel reports (verified live:
// claude 2.1.347 fullscreen; pi 1.10 in its default tuiMode "fullscreen",
// whose TuiAltScreen consumes every wheel/mouse sequence). Anything else on
// the alternate screen: no-op.
const WHEEL_AGENTS = new Set(['claude', 'pi']);
const WHEEL_REPORTS_MAX = 40; // per wheel message


async function serveTerminal(ws, paneId, url) {
  const say = (o) => { try { ws.send(JSON.stringify(o)); } catch {} };
  let term = null;
  let size = clampSize(url.searchParams.get('cols'), url.searchParams.get('rows'));
  // One at a time, in the order typed: a named key is an RPC, and the text
  // typed after it must not overtake it.
  let queue = Promise.resolve();
  const inOrder = (fn) => { queue = queue.then(fn).catch(() => {}); };
  const input = (data) => {
    const text = data.length <= 64 ? data.toString('latin1') : '';
    if (text && CURSOR_RUN.test(text)) {
      const keys = [...text.matchAll(/\x1b\[([ABCDHF])/g)].map((m) => CURSOR_KEYS[m[1]]);
      return inOrder(() => rpc('pane.send_keys', { pane_id: paneId, keys }));
    }
    inOrder(() => term?.write(data));
  };
  // The wheel walks herdr's own scrollback for the pane (what the TUI's wheel
  // does at a prompt). A program on the alternate screen has none (herdr
  // reports 0 there even with shell history behind it), and claude's
  // fullscreen view scrolls itself: it gets SGR wheel reports through the
  // attach, ~1 line each (claude accelerates bursts on its own). The attach
  // passes reports through blind, and a program that never asked for the mouse
  // would get them typed in, so only agents known to take the wheel get them.
  let wheelAt = { x: 1, y: 1 };
  const wheel = (n) => inOrder(async () => {
    const pane = (await rpc('pane.get', { pane_id: paneId })).pane;
    const sc = pane?.scroll;
    if (!sc) return;
    if (!sc.max_offset_from_bottom && !sc.offset_from_bottom) {
      if (!WHEEL_AGENTS.has(pane.agent) || !term) return;
      const btn = n > 0 ? 64 : 65;
      term.write(Buffer.from(`\x1b[<${btn};${wheelAt.x};${wheelAt.y}M`.repeat(Math.min(Math.abs(n), WHEEL_REPORTS_MAX)), 'latin1'));
      return;
    }
    const to = Math.max(0, Math.min(sc.max_offset_from_bottom ?? 0, (sc.offset_from_bottom ?? 0) + n));
    if (to !== sc.offset_from_bottom) await rpc('pane.scroll', { pane_id: paneId, offset_from_bottom: to });
  });
  const early = []; // keys typed while the attach is still coming up
  ws.on('error', () => {});
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (term) input(data);
      else if (early.length < 64) early.push(data);
      return;
    }
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (m?.t === 'r') {
      size = clampSize(m.c, m.r);
      term?.resize(size.cols, size.rows);
    } else if (m?.t === 'w' && term) {
      const n = Math.trunc(Number(m.n));
      const cell = (v, max) => Math.max(1, Math.min(max, Math.trunc(Number(v)) || 1));
      if (m.x != null || m.y != null) wheelAt = { x: cell(m.x, size.cols), y: cell(m.y, size.rows) };
      if (n && Math.abs(n) <= 500) wheel(n);
    }
  });
  // proxies (vite dev, tailscale serve) drop a quiet socket; and a browser
  // that vanished without a close must not hold the pane at its size forever
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const beat = setInterval(() => {
    if (!alive) return ws.terminate();
    alive = false;
    try { ws.ping(); } catch {}
  }, 25_000);
  ws.on('close', () => {
    clearInterval(beat);
    term?.close();
  });

  let pane;
  try {
    pane = (await rpc('pane.get', { pane_id: paneId })).pane;
    if (!pane?.terminal_id) throw new Error('no such pane');
  } catch (e) {
    say({ t: 'end', reason: 'gone', message: String(e.message ?? e) });
    return ws.close();
  }
  if (ws.readyState !== ws.OPEN) return;
  term = attachTerminal({
    terminalId: pane.terminal_id,
    cols: size.cols,
    rows: size.rows,
    takeover: url.searchParams.get('takeover') === '1',
    sock: HERDR_SOCK,
    onData: (d) => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > TERM_BACKLOG_MAX) return ws.close(4008, 'too slow');
      ws.send(d);
    },
    onEnd: (e) => {
      if (e.reason === 'exited' || e.reason === 'gone') scheduleRefresh(); // herdr closed the pane
      if (e.reason !== 'closed') say({ t: 'end', ...e });
      ws.close();
    },
  });
  say({ t: 'open' });
  for (const d of early.splice(0)) input(d);
}

server.listen(PORT, HOST, () => {
  console.log(`herdr-web listening on http://${HOST}:${PORT}${TOKEN ? ' (token auth on)' : ''}`);
  console.log(`  host ${HOSTNAME}, public ${PUBLIC_URL}; enrol a phone: npm run link (or GET /api/link)`);
  if (!TOKEN) {
    console.warn(
      `WARNING: HERDR_WEB_TOKEN unset — anyone who can reach this port${LOOPBACK ? ' (loopback only, so: this machine\'s users and whatever proxies to it)' : ''} can read your files and drive your agents, including starting new ones with --dangerously-skip-permissions.`,
    );
  }
});
