// Per-agent session-file adapters. Each adapter maps a herdr agent
// (agent name + cwd) to a transcript file on disk and translates its
// jsonl lines into normalized events:
//   { kind: 'user'|'assistant'|'thought'|'tool_use'|'tool_result'|'note'
//         |'command'|'command_out'|'usage',
//     text, name?, ts?, id?, input?, msgId?, usage?, summary?, images? }
// `images`: absolute paths of pictures the record carried inline (pi). A
// translator returns them as `media` [{ name, mime, data }]; readEvents
// writes the files (lib/media.js) and swaps the field.
// 'usage' is a zero-render event: per-turn token accounting the client folds
// into the turn footer (claude ships usage inline on message events; grok
// ships it once per turn).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { materializeMedia } from './media.js';

const HOME = os.homedir();
// claude's own override: a demo instance points this at a clean config dir
export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// ---------- grok ----------
// ~/.grok/sessions/<encodeURIComponent(cwd)>/<session_id>/ holds several
// jsonl files. We read updates.jsonl — an ACP session/update stream written
// LIVE during the turn (chat_history.jsonl lacks timestamps and usage) — and
// fall back to chat_history.jsonl for sessions from older grok versions.
// ~/.grok/active_sessions.json maps session_id -> {pid, cwd, opened_at}.

const grokDir = (cwd) => path.join(HOME, '.grok', 'sessions', encodeURIComponent(cwd));

// Pick the transcript file for a session dir: updates.jsonl when it has
// content (current grok), else chat_history.jsonl (pre-ACP sessions).
function grokSessionFile(dir) {
  const updates = path.join(dir, 'updates.jsonl');
  try {
    if (fs.statSync(updates).size > 0) return updates;
  } catch {}
  const chat = path.join(dir, 'chat_history.jsonl');
  return fs.existsSync(chat) ? chat : null;
}

async function grokActiveSessions() {
  try {
    return JSON.parse(await fsp.readFile(path.join(HOME, '.grok', 'active_sessions.json'), 'utf8'));
  } catch {
    return [];
  }
}

// Filesystem fallback when active_sessions.json has no entry for a pane:
// scan the cwd's session dirs, skipping ones claimed by other LIVE
// registered processes. With the pane's process start time, only a session
// created near it (±5 min) may bind — never an old session; without it,
// best effort: the most recently written transcript.
const GROK_SCAN_WINDOW_MS = 5 * 60_000;
export async function grokScanSessions(base, { claimed = new Set(), startedAt = null } = {}) {
  let names;
  try { names = await fsp.readdir(base); } catch { return null; }
  const rows = [];
  for (const n of names) {
    if (claimed.has(n)) continue;
    const dir = path.join(base, n);
    const file = grokSessionFile(dir);
    if (!file) continue;
    let createdAt = 0;
    try {
      const s = JSON.parse(await fsp.readFile(path.join(dir, 'summary.json'), 'utf8'));
      createdAt = Date.parse(s.created_at ?? '') || 0;
    } catch { continue; }
    let mtimeMs = 0;
    try { mtimeMs = (await fsp.stat(file)).mtimeMs; } catch {}
    rows.push({ sessionId: n, file, createdAt, mtimeMs });
  }
  if (!rows.length) return null;
  if (startedAt) {
    const near = rows.filter((r) => Math.abs(r.createdAt - startedAt) < GROK_SCAN_WINDOW_MS);
    near.sort((a, b) => Math.abs(a.createdAt - startedAt) - Math.abs(b.createdAt - startedAt));
    if (near[0]) return near[0];
    // Window miss ≠ no session: a /clear >5min into the process creates a
    // fresh dir far from process start. Anything created AFTER the process
    // started is fair game (newest activity wins); anything older is a stale
    // session that must never masquerade as this pane.
    const later = rows.filter((r) => r.createdAt > startedAt);
    later.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return later[0] ?? null;
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows[0];
}

// hints: { pid?, startedAt?, sessionId? }. Correlation strength, strongest first:
//   1. pid — the pane's actual grok process in active_sessions.json. Exact.
//      /clear (or a new chat in-process) can leave MULTIPLE entries for the
//      same pid; always pick newest opened_at so we don't stick to the
//      pre-clear empty shell (Array.find would keep the stale first row).
//   2. sessionId — a pane spawned with --resume is pinned to that session.
//   3. cwd + live pid + newest opened_at — only when the pane's pid is
//      UNKNOWN (/proc unavailable). When we know the pid and it isn't
//      registered, every active entry belongs to some other process.
//   4. filesystem scan — active_sessions.json is rewritten wholesale on each
//      grok launch, so a concurrent session's entry vanishes while its
//      process lives on. A missing entry proves nothing; the session dirs
//      on disk are the durable record.
export function pickActiveByPid(active, pid) {
  return active
    .filter((s) => s.pid === pid)
    .sort((a, b) => (a.opened_at < b.opened_at ? 1 : -1))[0] ?? null;
}

async function grokFindSession(cwd, hints = {}) {
  const active = await grokActiveSessions();
  let sess = null;
  if (hints.pid) sess = pickActiveByPid(active, hints.pid);
  if (!sess && hints.sessionId) {
    const dir = path.join(grokDir(cwd), hints.sessionId);
    const file = grokSessionFile(dir);
    if (file) return { file, sessionId: hints.sessionId };
  }
  if (!sess && !hints.pid) {
    sess = active
      .filter((s) => s.cwd === cwd && pidAlive(s.pid))
      .sort((a, b) => (a.opened_at < b.opened_at ? 1 : -1))[0] ?? null;
  }
  if (!sess) {
    const claimed = new Set(active.filter((s) => pidAlive(s.pid)).map((s) => s.session_id));
    const hit = await grokScanSessions(grokDir(cwd), { claimed, startedAt: hints.startedAt ?? null });
    return hit ? { file: hit.file, sessionId: hit.sessionId } : null;
  }
  // trust the active entry's own cwd — it survives --cwd and in-session cd
  const dir = path.join(grokDir(sess.cwd ?? cwd), sess.session_id);
  const file = grokSessionFile(dir);
  return file ? { file, sessionId: sess.session_id } : null;
}

// Resumable-session inventory for a cwd, newest first — grok's summary.json
// carries everything a picker row needs. Sessions that were never prompted
// (no updates.jsonl content) are noise and skipped.
export async function listGrokSessions(cwd, { limit = 20 } = {}) {
  const base = grokDir(cwd);
  let names;
  try { names = await fsp.readdir(base); } catch { return []; }
  const rows = [];
  for (const n of names) {
    const dir = path.join(base, n);
    let summary;
    try {
      summary = JSON.parse(await fsp.readFile(path.join(dir, 'summary.json'), 'utf8'));
    } catch { continue; }
    const file = path.join(dir, 'updates.jsonl');
    let st;
    try { st = await fsp.stat(file); } catch { continue; }
    if (!st.size) continue;
    rows.push({
      sessionId: n,
      mtime: Date.parse(summary.last_active_at ?? summary.updated_at ?? '') || st.mtimeMs,
      size: st.size,
      title: summary.generated_title ?? summary.session_summary ?? null,
      file,
    });
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  return Promise.all(rows.slice(0, limit).map(async (r) => ({
    sessionId: r.sessionId,
    mtime: r.mtime,
    size: r.size,
    title: r.title,
    firstPrompt: await grokFirstPrompt(r.file),
  })));
}

// First user message in an updates.jsonl head chunk — the picker-row preview.
async function grokFirstPrompt(file) {
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return null; }
  try {
    const len = Math.min((await fh.stat()).size, 65_536);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    for (const line of buf.toString('utf8').split('\n')) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const u = obj.params?.update;
      if (u?.sessionUpdate === 'user_message_chunk' && u.content?.text?.trim()) {
        return u.content.text.trim().slice(0, 200);
      }
    }
    return null;
  } finally {
    await fh.close();
  }
}

// One translate for both grok file formats, discriminated per line by the
// PAYLOAD shape, not the method string: updates.jsonl mixes plain
// 'session/update' envelopes with namespaced '_x.ai/session/update' ones
// (turn_completed rides the latter). Legacy chat_history.jsonl lines are
// {type: ...}.
function grokTranslate(obj) {
  if (typeof obj.params?.update?.sessionUpdate === 'string') return grokTranslateUpdate(obj);
  return grokTranslateChat(obj);
}

const grokContentText = (content) => {
  // updates.jsonl content shapes: {type:'text',text}, or arrays of
  // {type:'content', content:{type:'text',text}} on tool updates
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => grokContentText(b?.content ?? b?.text ?? b))
      .filter(Boolean)
      .join('\n');
  }
  if (typeof content.text === 'string') return content.text;
  return '';
};

// Fallback for tool results that ship only rawOutput. Shapes verified against
// the live corpus:
//   {type, Content:{content}}                 file/dir tools
//   {type, Result:{output | message}}         task tools
//   {type, TodosUpdated:{summary_for_prompt}} todo tool
//   {type, MultiResult:{summary, results}}    batched task output
//   {action:{…}, id, status}                  backend search — stringified
function grokRawOutputText(raw) {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  const first = (...vals) => vals.find((v) => typeof v === 'string' && v.trim()) ?? '';
  const inner = raw.Content ?? raw.Result ?? raw.TodosUpdated ?? raw.MultiResult ?? null;
  const s = first(
    inner?.content, inner?.output, inner?.message, inner?.summary_for_prompt,
    inner?.summary, raw.output_for_prompt,
  );
  if (s) return s;
  try { return JSON.stringify(raw).slice(0, 4000); } catch { return ''; }
}

function grokTranslateUpdate(obj) {
  const u = obj.params?.update ?? {};
  const meta = obj.params?._meta ?? {};
  const ms = meta.agentTimestampMs ?? (obj.timestamp ? obj.timestamp * 1000 : null);
  const ts = ms ? new Date(ms).toISOString() : undefined;
  switch (u.sessionUpdate) {
    case 'user_message_chunk': {
      const text = grokContentText(u.content).trim();
      // harness-injected context (task notifications etc.) rides in as a
      // synthetic user turn — same filter the legacy chat path applies
      if (text.startsWith('<system-reminder>')) return [];
      return text ? [{ kind: 'user', text, ts }] : [];
    }
    case 'agent_message_chunk': {
      const text = grokContentText(u.content);
      return text.trim() ? [{ kind: 'assistant', text, ts }] : [];
    }
    case 'agent_thought_chunk': {
      const text = grokContentText(u.content);
      return text.trim() ? [{ kind: 'thought', text, ts }] : [];
    }
    case 'tool_call':
      return [{
        kind: 'tool_use',
        name: u.title ?? 'tool',
        text: prettyArgs(u.rawInput),
        ts,
        id: u.toolCallId,
        input: u.rawInput ?? null,
      }];
    case 'tool_call_update': {
      // pending → in_progress churn is noise; only terminal states become the
      // paired result (a pending call with no terminal update = blocked)
      if (u.status !== 'completed' && u.status !== 'failed') return [];
      // ~8% of completed updates carry no `content` at all, only rawOutput
      // (e.g. {"rawOutput":{"type":"ListDir","Content":{"content":"…"}}}) —
      // without the fallback those render as empty results
      const text = grokContentText(u.content) || grokRawOutputText(u.rawOutput);
      return [{ kind: 'tool_result', text, ts, id: u.toolCallId }];
    }
    case 'turn_completed': {
      const us = u.usage;
      if (!us || !us.outputTokens) return [];
      return [{ kind: 'usage', text: '', ts, usage: { out: us.outputTokens, ctx: us.inputTokens ?? 0 } }];
    }
    case 'plan': {
      const mark = { completed: '✔', in_progress: '▸', pending: '·' };
      const text = (u.entries ?? [])
        .map((e) => `${mark[e.status] ?? '·'} ${e.content}`)
        .join('\n');
      return text ? [{ kind: 'note', name: 'plan', text, ts }] : [];
    }
    case 'task_backgrounded':
      // resolve the pending tool call so it doesn't read as blocked
      return [{ kind: 'tool_result', text: '⏳ moved to background — still running', ts, id: u.tool_call_id }];
    case 'task_completed': {
      const cmd = (u.task_snapshot?.command ?? '').split('\n')[0].slice(0, 120);
      return [{ kind: 'note', name: 'task', text: `background task finished${cmd ? `: ${cmd}` : ''}`, ts }];
    }
    default:
      return []; // session_recap, current_mode_update, retry_state, subagent_*
  }
}

// Legacy chat_history.jsonl (no timestamps, flushed per record).
function grokTranslateChat(obj) {
  switch (obj.type) {
    case 'user': {
      // grok marks its injected context turns (system reminders, project
      // instructions, task notifications) with synthetic_reason
      if (obj.synthetic_reason) return [];
      let text = (Array.isArray(obj.content) ? obj.content : [])
        .filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      if (/^<(user_info|system|env)/.test(text.trim())) return [];
      text = text.trim().replace(/^<user_query>\n?/, '').replace(/\n?<\/user_query>$/, '');
      return text ? [{ kind: 'user', text }] : [];
    }
    case 'assistant': {
      const out = [];
      if (typeof obj.content === 'string' && obj.content.trim()) {
        out.push({ kind: 'assistant', text: obj.content });
      }
      for (const tc of obj.tool_calls ?? []) {
        out.push({
          kind: 'tool_use', name: tc.name, text: prettyArgs(tc.arguments),
          id: tc.id, input: parseMaybe(tc.arguments),
        });
      }
      return out;
    }
    case 'reasoning': {
      const text = (obj.summary ?? [])
        .filter((b) => b.type === 'summary_text').map((b) => b.text).join('\n');
      return text ? [{ kind: 'thought', text }] : [];
    }
    case 'tool_result':
      return [{ kind: 'tool_result', text: str(obj.content), id: obj.tool_call_id }];
    case 'backend_tool_call': {
      const k = obj.kind ?? {};
      return [{ kind: 'tool_use', name: k.tool_type ?? 'backend', text: prettyArgs(k.action) }];
    }
    default:
      return []; // system prompt etc.
  }
}

// ---------- claude code ----------
// ~/.claude/projects/<slug(cwd)>/<session-uuid>.jsonl. Correlation ladder:
// pid registry > terminal title > resume pin > created-since-process-start
// > newest mtime. Only the first three are exact; the last two are guesses
// and honour `hints.exclude` (files already claimed by sibling panes).

const claudeProjectsDir = path.join(CLAUDE_DIR, 'projects');

function claudeSlug(cwd) {
  return cwd.replace(/[/.]/g, '-');
}

// /proc/<pid>/stat field 22 — process start in clock ticks since boot, the
// value claude records as `procStart`. null where /proc is absent (mac).
function procStartTicks(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch {
    return null;
  }
}

// Claude Code ≥ 2.1.290 keeps a per-process registry at
// ~/.claude/sessions/<pid>.json — {pid, sessionId, cwd, procStart, …},
// rewritten in place on /clear. One file per pid, so unlike grok's
// active_sessions.json nothing clobbers it. With the pid herdr reports for
// the pane this is an exact binding. Returns null for a missing entry or
// one left behind by a dead process whose pid was reused (procStart guard).
export function claudeRegistryEntry(pid) {
  let reg;
  try {
    reg = JSON.parse(fs.readFileSync(path.join(CLAUDE_DIR, 'sessions', `${pid}.json`), 'utf8'));
  } catch {
    return null;
  }
  if (!reg?.sessionId || (reg.pid != null && Number(reg.pid) !== Number(pid))) return null;
  const ticks = procStartTicks(pid);
  if (ticks != null) {
    if (reg.procStart != null && String(reg.procStart) !== String(ticks)) return null;
  } else if (!pidAlive(pid)) {
    return null;
  }
  return reg;
}

// The jsonl for a known session id. It lives under the slug of the LAUNCH
// cwd; the registry's cwd is live and can move (worktree hand-off), so try
// the candidate cwds first and only then every project dir.
async function claudeSessionFile(sessionId, cwds) {
  const tried = new Set();
  for (const c of cwds) {
    if (!c) continue;
    const dir = path.join(claudeProjectsDir, claudeSlug(c));
    if (tried.has(dir)) continue;
    tried.add(dir);
    const p = path.join(dir, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  let names;
  try { names = await fsp.readdir(claudeProjectsDir); } catch { return null; }
  for (const n of names) {
    const dir = path.join(claudeProjectsDir, n);
    if (tried.has(dir)) continue;
    const p = path.join(dir, `${sessionId}.jsonl`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// Claude Code ≥ 2.1.310 can park an interactive conversation into a
// background worker (`parkedJobId` in the pane's registry entry, `jobId` in
// the worker's). The worker forks the history into a NEW jsonl and the old
// file ends with {"type":"continued-in","continuedInSessionId":…}; every
// reply from then on — and every prompt typed into the pane, which the TUI
// relays — lands in the new file. Follow the pointer the way claude itself
// does: scanning back from the tail, a continued-in counts only while no
// user/assistant record follows it (one after means the old file is live
// again). Bounded tail read, memoised per (file, size, mtime) since the
// roster re-resolves every pane every few seconds.
const continuedCache = new Map(); // file -> { key, next }
async function claudeContinuedIn(file) {
  let st;
  try { st = await fsp.stat(file); } catch { return null; }
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = continuedCache.get(file);
  if (hit && hit.key === key) return hit.next;
  let next = null;
  let fh;
  try {
    fh = await fsp.open(file, 'r');
    const len = Math.min(st.size, 65_536);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, st.size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const l = lines[i];
      if (!l.includes('"continued-in"') && !l.includes('"user"') && !l.includes('"assistant"')) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; } // the cut first line
      if (o.type === 'continued-in') {
        if (typeof o.continuedInSessionId === 'string' && o.continuedInSessionId) next = o.continuedInSessionId;
        break;
      }
      if ((o.type === 'user' || o.type === 'assistant') && !o.isApiErrorMessage) break;
    }
  } catch {
  } finally {
    await fh?.close();
  }
  if (continuedCache.size > 512) continuedCache.clear();
  continuedCache.set(file, { key, next });
  return next;
}

// Hop along continued-in pointers (bounded, cycle-safe). A pointer to a
// file that doesn't exist yet keeps the current one — the worker hasn't
// written anything to show. The result carries `continuedFrom` (the id the
// pane itself is registered under) when a hop happened.
async function claudeFollowContinuation(found, cwds) {
  if (!found?.file) return found;
  let { file, sessionId } = found;
  const seen = new Set([sessionId]);
  for (let hops = 0; hops < 8; hops += 1) {
    const next = await claudeContinuedIn(file);
    if (!next || seen.has(next)) break;
    // same project dir first — a fork keeps the launch cwd
    let nf = path.join(path.dirname(file), `${next}.jsonl`);
    if (!fs.existsSync(nf)) nf = await claudeSessionFile(next, cwds);
    if (!nf) break;
    seen.add(next);
    file = nf;
    sessionId = next;
  }
  if (sessionId === found.sessionId) return found;
  return { ...found, file, sessionId, continuedFrom: found.continuedFrom ?? found.sessionId };
}

// The worker a parked pane hands off to, by `jobId` in ITS registry entry.
// This beats the continued-in chain: a /clear inside the worker gives it a
// fresh session id and writes no pointer anywhere (the chain dead-ends on the
// pre-clear file), but the worker's registry entry is rewritten in place like
// any other claude's. Live entries only (procStart guard); the last one seen
// per job is remembered so a worker that has exited still resolves to where
// the conversation went. Short TTL: the roster re-resolves every few seconds.
const parkedSeen = new Map(); // jobId -> { sessionId, cwd }
let workerScan = { at: 0, byJob: new Map() };
async function claudeParkedWorker(jobId) {
  if (Date.now() - workerScan.at > 1500) {
    const byJob = new Map();
    const dir = path.join(CLAUDE_DIR, 'sessions');
    let names = [];
    try { names = await fsp.readdir(dir); } catch {}
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      let o;
      try { o = JSON.parse(await fsp.readFile(path.join(dir, n), 'utf8')); } catch { continue; }
      if (!o?.jobId || o.kind !== 'bg' || !o.sessionId) continue;
      const live = claudeRegistryEntry(o.pid ?? path.basename(n, '.json'));
      if (live) byJob.set(o.jobId, { sessionId: live.sessionId, cwd: live.cwd });
    }
    workerScan = { at: Date.now(), byJob };
    for (const [j, w] of byJob) parkedSeen.set(j, w);
    if (parkedSeen.size > 256) parkedSeen.delete(parkedSeen.keys().next().value);
  }
  return workerScan.byJob.get(jobId) ?? parkedSeen.get(jobId) ?? null;
}

async function claudeFindSession(cwd, hints = {}) {
  const found = await claudeFindSessionRaw(cwd, hints);
  return claudeFollowContinuation(found, [cwd]);
}

async function claudeFindSessionRaw(cwd, hints = {}) {
  if (hints.pid) {
    const reg = claudeRegistryEntry(hints.pid);
    if (reg) {
      if (reg.parkedJobId) {
        const w = await claudeParkedWorker(reg.parkedJobId);
        const wf = w && await claudeSessionFile(w.sessionId, [w.cwd, reg.cwd, cwd]);
        if (wf) return { file: wf, sessionId: w.sessionId, continuedFrom: reg.sessionId };
      }
      const file = await claudeSessionFile(reg.sessionId, [reg.cwd, cwd]);
      // Registered but no jsonl yet: a fresh session before its first
      // message. Say "nothing yet" — falling through to the guesses below
      // is exactly how a fresh pane used to show a sibling's transcript.
      return file ? { file, sessionId: reg.sessionId } : null;
    }
  }
  const exclude = hints.exclude ?? new Set();
  const dir = path.join(claudeProjectsDir, claudeSlug(cwd));
  let names;
  try { names = await fsp.readdir(dir); } catch { return null; }
  const files = [];
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue;
    const p = path.join(dir, n);
    try {
      const st = await fsp.stat(p);
      files.push({ p, mtime: st.mtimeMs, birth: st.birthtimeMs });
    } catch {}
  }
  files.sort((a, b) => b.mtime - a.mtime);
  // Multiple sessions can share a cwd (e.g. background claude jobs). Claude
  // mirrors its jsonl `ai-title` into the terminal title herdr reports, so a
  // title match beats newest-mtime.
  const wanted = (hints.title ?? '').trim();
  if (wanted) {
    for (const f of files.slice(0, 10)) {
      const t = await lastAiTitle(f.p);
      if (t && (t === wanted || wanted.endsWith(t) || wanted.startsWith(t))) {
        return { file: f.p, sessionId: path.basename(f.p, '.jsonl') };
      }
    }
  }
  // A session the caller resumed on purpose (web spawn with --resume) is
  // pinned: trust it while the file exists. The title match above still
  // outranks it so a /clear inside a resumed pane (new session id, new
  // ai-title) can rebind away from the stale pin.
  if (hints.sessionId) {
    const f = files.find((x) => path.basename(x.p, '.jsonl') === hints.sessionId);
    if (f) return { file: f.p, sessionId: hints.sessionId };
  }
  // Guesses from here on: never hand a pane a file a sibling already owns.
  const free = files.filter((f) => !exclude.has(path.basename(f.p, '.jsonl')));
  // No title match. When the caller knows when this pane's claude process
  // started, only accept files CREATED since then: claude doesn't write the
  // jsonl until the first message, and binding a fresh pane to a neighbor's
  // recently-active session (same cwd, newer mtime) is worse than showing
  // nothing. Caveat: `claude --resume` reuses a pre-existing file, but those
  // sessions carry an ai-title and are caught above.
  if (hints.startedAfter) {
    const cutoff = hints.startedAfter - 120_000; // clock/fs slack
    // only trust the filter where the fs actually reports creation times
    // (birthtime is 0 on some NFS/overlay mounts) — else newest-mtime below
    const dated = free.filter((f) => f.birth > 0);
    if (dated.length) {
      const own = dated.filter((f) => f.birth >= cutoff);
      return own[0] ? { file: own[0].p, sessionId: path.basename(own[0].p, '.jsonl') } : null;
    }
  }
  return free[0] ? { file: free[0].p, sessionId: path.basename(free[0].p, '.jsonl') } : null;
}

// Resumable-session inventory for a cwd: every jsonl in the project dir,
// newest first, with just enough metadata for a picker row. Title comes from
// the tail (`ai-title` lines accumulate; last wins), the first-prompt preview
// from the head — both bounded reads, session files reach tens of MB.
export async function listClaudeSessions(cwd, { limit = 20 } = {}) {
  const dir = path.join(CLAUDE_DIR, 'projects', claudeSlug(cwd));
  let names;
  try { names = await fsp.readdir(dir); } catch { return []; }
  const files = [];
  for (const n of names) {
    if (!n.endsWith('.jsonl')) continue;
    const p = path.join(dir, n);
    try {
      const st = await fsp.stat(p);
      if (st.size > 0) files.push({ p, mtime: st.mtimeMs, size: st.size });
    } catch {}
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return Promise.all(files.slice(0, limit).map(async (f) => ({
    sessionId: path.basename(f.p, '.jsonl'),
    mtime: f.mtime,
    size: f.size,
    title: await lastAiTitle(f.p),
    firstPrompt: await firstUserPrompt(f.p),
  })));
}

// One entry point for the /api/sessions route.
export function listSessions(kind, cwd, opts) {
  if (kind === 'grok') return listGrokSessions(cwd, opts);
  if (kind === 'codex') return listCodexSessions(cwd, opts);
  if (kind === 'pi') return listPiSessions(cwd, opts);
  return listClaudeSessions(cwd, opts);
}

// First real user message in a session file, truncated for preview rows.
// Sessions routinely open with /clear — a slash command is only the preview
// of last resort, when no typed prompt appears in the head chunk.
async function firstUserPrompt(file) {
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return null; }
  try {
    const len = Math.min((await fh.stat()).size, 65_536);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    let command = null;
    for (const line of buf.toString('utf8').split('\n')) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type !== 'user') continue;
      for (const ev of claudeTranslate(obj)) {
        if (ev.kind === 'user' && ev.text.trim()) return ev.text.trim().slice(0, 200);
        if (ev.kind === 'command' && !command) {
          command = `/${ev.name.replace(/^\//, '')} ${ev.text}`.trim().slice(0, 200);
        }
      }
    }
    return command;
  } finally {
    await fh.close();
  }
}

async function lastAiTitle(file) {
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return null; }
  try {
    const size = (await fh.stat()).size;
    const len = Math.min(size, 131_072);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    // custom-title (user renamed the session) supersedes ai-title in the
    // terminal title claude reports — whichever appears LAST wins, so take
    // the first hit of either kind scanning from the tail
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].includes('"ai-title"') && !lines[i].includes('"custom-title"')) continue;
      try {
        const o = JSON.parse(lines[i]);
        if (o.type === 'ai-title' && o.aiTitle) return o.aiTitle;
        if (o.type === 'custom-title' && o.customTitle) return o.customTitle;
      } catch {}
    }
    return null;
  } finally {
    await fh.close();
  }
}

// The pictures in a claude record: what a tool handed the model as base64 (a
// Read of a png — every one of 219 in the 60 newest sessions, measured
// 2026-12-13 — or an MCP screenshot) and a paste in the prompt. This is the
// copy the model saw, downscaled by claude code; the step row still opens
// the file itself. Same transient `media` as pi (see piMedia).
function claudeMediaNamer(obj) {
  const stamp = String(obj.timestamp ?? '').replace(/\.\d+Z?$/, '').replace(/[-:]/g, '').replace('T', '-');
  let n = 0;
  return () => `${stamp || 'img'}-${String(obj.uuid ?? 'x').slice(0, 8)}-${++n}`;
}
function claudeMedia(content, name) {
  if (!Array.isArray(content)) return {};
  const media = [];
  for (const b of content) {
    const src = b?.type === 'image' ? b.source : null;
    if (src?.type !== 'base64' || typeof src.data !== 'string' || !src.data) continue;
    media.push({ name: name(), mime: src.media_type, data: src.data });
  }
  return media.length ? { media } : {};
}

function claudeTranslate(obj) {
  const ts = obj.timestamp;
  if (obj.type === 'user') {
    // the post-compaction recap rides as a "user" record — it's claude's
    // own summary, not something the user said; the boundary note covers it
    if (obj.isSidechain || obj.isCompactSummary) return [];
    // isMeta = text claude code injects for the model, never typed: the
    // "[Image: original WxH … Multiply coordinates by …]" companion after
    // every image read, a skill's "Base directory for this skill" preamble,
    // the slash-command caveat. Shown as a user bubble it reads as tool
    // chatter spilling into the chat. Tool results still pass.
    const meta = obj.isMeta === true;
    const c = obj.message?.content;
    // /compact echoes its own text as a plain prompt record before the
    // boundary; the <command-name> record after it is the real pill
    if (typeof c === 'string' && /^\/compact(\s|$)/.test(c.trim())) return [];
    if (typeof c === 'string') return meta ? [] : userText(c, ts);
    const out = [];
    const name = claudeMediaNamer(obj);
    for (const b of c ?? []) {
      if (b.type === 'text' && !meta) out.push(...userText(b.text, ts));
      if (b.type === 'tool_result') {
        const ev = { kind: 'tool_result', text: str(b.content), ts, id: b.tool_use_id, ...claudeMedia(b.content, name) };
        if (b.is_error) ev.error = true;
        // AskUserQuestion: the picks, keyed by question text. claude writes
        // one result per record, so the record-level payload is this result's.
        const ans = obj.toolUseResult?.answers;
        if (ans && typeof ans === 'object' && !Array.isArray(ans)) ev.answers = ans;
        out.push(ev);
      }
    }
    // a picture pasted into the prompt sits beside its text block
    if (!meta) {
      const said = out.find((e) => e.kind === 'user');
      if (said) Object.assign(said, claudeMedia(c, name));
    }
    return out;
  }
  if (obj.type === 'assistant') {
    if (obj.isSidechain) return [];
    // usage repeats on every content-block line of the same API message —
    // ship msgId alongside so the client can dedupe when summing per turn
    const u = obj.message?.usage;
    // model + effort ride along too: the session readout (header) takes them
    // from the newest assistant record — nothing on the TUI screen shows them
    const meta = u && !obj.isApiErrorMessage && obj.message?.model !== '<synthetic>'
      ? {
          msgId: obj.message?.id,
          usage: {
            out: u.output_tokens ?? 0,
            ctx: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
              + (u.cache_creation_input_tokens ?? 0),
          },
          ...(obj.message?.model ? { model: obj.message.model } : {}),
          ...(typeof obj.effort === 'string' ? { effort: obj.effort } : {}),
        }
      : {};
    const out = [];
    for (const b of obj.message?.content ?? []) {
      if (b.type === 'text' && b.text.trim()) out.push({ kind: 'assistant', text: b.text, ts, ...meta });
      else if (b.type === 'thinking' && b.thinking?.trim()) {
        // thinkingDisplay "updates" (2.1.32x+): the block carries a short
        // progress line written for the user, not reasoning. The TUI prints
        // it as a statement ("● … · summary"), about 30% of what it says
        // mid-turn (measured 2026-12-13) — folded into the activity group as
        // a thought it was simply missing from the conversation here.
        if (obj.thinkingDisplay === 'updates') out.push({ kind: 'assistant', text: b.thinking, ts, summary: true, ...meta });
        else out.push({ kind: 'thought', text: b.thinking, ts, ...meta });
      } else if (b.type === 'tool_use') {
        out.push({ kind: 'tool_use', name: b.name, text: prettyArgs(b.input), ts, id: b.id, input: b.input, ...meta });
      }
    }
    return out;
  }
  if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
    return [{ kind: 'note', name: 'compact', text: 'context compacted', ts }];
  }
  return []; // mode, attachment, file-history-snapshot, summary, ...
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

// claude writes `&` `<` `>` in command output as entities
const unescapeHtml = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

const tagBody = (s, tag) => s.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? '';

// A slash command lands as three consecutive user records: a caveat notice,
// a <command-name> block, and the command's stdout. Surface the latter two
// as command/command_out events; drop the rest of the meta shapes.
// `!` bash mode is the same idea: <bash-input> then one record carrying
// <bash-stdout> and <bash-stderr> — a command named `!`.
function userText(t, ts) {
  const s = (t ?? '').trim();
  // a background task (agent, command, monitor) reporting in: it is what
  // starts the turn that follows, so say so instead of dropping it
  if (s.startsWith('<task-notification>')) {
    const summary = tagBody(s, 'summary').replace(/\s+/g, ' ').trim();
    return summary ? [{ kind: 'note', name: 'task', text: summary, ts }] : [];
  }
  if (s === '' || s.startsWith('<system-reminder>')
    || s.startsWith('<local-command-caveat>')
    // interrupt markers aren't things the user said — the web UI already
    // shows its own ⏹ marker on the stopped bubble
    || s.startsWith('[Request interrupted by user')) return [];
  // (a skill's command leads with <command-message>, a built-in's with <command-name>)
  if (s.startsWith('<command-name>') || s.startsWith('<command-message>')) {
    const name = s.match(/<command-name>([\s\S]*?)<\/command-name>/)?.[1]?.trim() ?? '';
    const args = s.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? '';
    return name ? [{ kind: 'command', name, text: args, ts }] : [];
  }
  if (s.startsWith('<bash-input>')) {
    const cmd = tagBody(s, 'bash-input').trim();
    return cmd ? [{ kind: 'command', name: '!', text: unescapeHtml(cmd), ts }] : [];
  }
  if (s.startsWith('<bash-stdout>') || s.startsWith('<bash-stderr>')) {
    const out = unescapeHtml(tagBody(s, 'bash-stdout').replace(ANSI_RE, '')).replace(/\s+$/, '');
    const err = unescapeHtml(tagBody(s, 'bash-stderr').replace(ANSI_RE, '')).trim();
    return [
      ...(out.trim() ? [{ kind: 'command_out', text: out, ts }] : []),
      ...(err ? [{ kind: 'command_err', text: err, ts }] : []),
    ];
  }
  if (s.startsWith('<local-command-stdout>')) {
    const body = s
      .replace(/^<local-command-stdout>/, '').replace(/<\/local-command-stdout>$/, '')
      .replace(ANSI_RE, '').trim();
    return body ? [{ kind: 'command_out', text: body, ts }] : [];
  }
  return [{ kind: 'user', text: unwrapPastes(t), ts }];
}

// Newer Claude Code records a bracketed paste wrapped as
// `<pasted_content id="000e">\n…\n</pasted_content id="000e">`, so a
// web-sent prompt (always pasted) comes back tagged and never matches its
// optimistic bubble. Keep just what was pasted.
const PASTE_RE = /<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">/g;
const unwrapPastes = (t) => (t.includes('<pasted_content') ? t.replace(PASTE_RE, '$2') : t);

// ---------- codex ----------
// ~/.codex/sessions/YYYY/MM/DD/rollout-<local-ts>-<session-uuid>.jsonl — one
// file per session, the uuid is the filename tail. Verified against codex
// 0.162 (2026-10). Every line is {timestamp, ordinal, type, payload}:
//   session_meta   payload.id + payload.cwd (line 1)
//   response_item  the model-visible history: message / reasoning /
//                  function_call(+_output) / custom_tool_call(+_output)
//   event_msg      UI events — item_completed DUPLICATES the response_items
//                  (skip), token_count carries per-response usage
// Correlation ladder, all but the last exact:
//   1. the session id herdr reports for the pane (its SessionStart hook —
//      `herdr integration install codex`)
//   2. the rollout the pane's codex process holds open (/proc/<pid>/fd)
//   3. resume pin
//   4. session_meta.cwd match, created since the process started

const codexSessionsDir = () =>
  path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'sessions');
const CODEX_ROLLOUT_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const codexIdOf = (file) => path.basename(file).match(CODEX_ROLLOUT_RE)?.[1] ?? null;

// Rollout files newest first. The YYYY/MM/DD dirs and the timestamped names
// both sort lexically, so this walks back in time and can stop early.
async function* codexRollouts() {
  const desc = async (dir) => {
    try { return (await fsp.readdir(dir)).sort().reverse(); } catch { return []; }
  };
  const root = codexSessionsDir();
  for (const y of await desc(root)) {
    for (const m of await desc(path.join(root, y))) {
      for (const d of await desc(path.join(root, y, m))) {
        const dir = path.join(root, y, m, d);
        for (const n of await desc(dir)) {
          if (CODEX_ROLLOUT_RE.test(n)) yield path.join(dir, n);
        }
      }
    }
  }
}

const codexFileCache = new Map(); // sessionId -> rollout path
async function codexFileById(sessionId) {
  const hit = codexFileCache.get(sessionId);
  if (hit && fs.existsSync(hit)) return hit;
  for await (const file of codexRollouts()) {
    if (codexIdOf(file) === sessionId) {
      codexFileCache.set(sessionId, file);
      return file;
    }
  }
  return null;
}

// The rollout a live codex process is appending to — it keeps the file open
// for the life of the session, and swaps it on /new. Linux only.
function codexOpenRollout(pid) {
  const fdDir = `/proc/${pid}/fd`;
  let fds;
  try { fds = fs.readdirSync(fdDir); } catch { return null; }
  for (const fd of fds) {
    let target;
    try { target = fs.readlinkSync(path.join(fdDir, fd)); } catch { continue; }
    if (codexIdOf(target)) return target;
  }
  return null;
}

// session_meta is line 1, but it embeds the full base instructions (~20 KB).
async function codexMeta(file) {
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return null; }
  try {
    const buf = Buffer.alloc(131_072);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.toString('utf8', 0, bytesRead);
    const nl = head.indexOf('\n');
    if (nl === -1) return null;
    const obj = JSON.parse(head.slice(0, nl));
    return obj.type === 'session_meta' ? obj.payload ?? null : null;
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

// How far back the cwd scans look — a rollout past this many files is
// reachable by id (exact tiers, resume pin) but not by guessing.
const CODEX_SCAN_FILES = 300;

async function codexFindSession(cwd, hints = {}) {
  const byId = async (id) => {
    const file = id ? await codexFileById(id) : null;
    return file ? { file, sessionId: id } : null;
  };
  const reported = await byId(hints.agentSessionId);
  if (reported) return reported;
  if (hints.pid) {
    const file = codexOpenRollout(hints.pid);
    if (file) return { file, sessionId: codexIdOf(file) };
  }
  const pinned = await byId(hints.sessionId);
  if (pinned) return pinned;
  // Guess: never a file a sibling owns, and — when the process start is
  // known — only one created since (same reasoning as claudeFindSession).
  const exclude = hints.exclude ?? new Set();
  const cutoff = hints.startedAfter ? hints.startedAfter - 120_000 : null;
  let seen = 0;
  for await (const file of codexRollouts()) {
    if ((seen += 1) > CODEX_SCAN_FILES) break;
    const id = codexIdOf(file);
    if (exclude.has(id)) continue;
    const meta = await codexMeta(file);
    if (meta?.cwd !== cwd) continue;
    if (cutoff != null) {
      const created = Date.parse(meta.timestamp ?? '') || 0;
      if (created < cutoff) return null; // newest-first: everything after is older
    }
    return { file, sessionId: id };
  }
  return null;
}

// Resumable-session inventory for a cwd, newest first. Sub-agent threads and
// never-prompted sessions are noise and skipped.
export async function listCodexSessions(cwd, { limit = 20 } = {}) {
  const rows = [];
  let seen = 0;
  for await (const file of codexRollouts()) {
    if ((seen += 1) > CODEX_SCAN_FILES || rows.length >= limit) break;
    const meta = await codexMeta(file);
    if (meta?.cwd !== cwd) continue;
    if (meta.thread_source && meta.thread_source !== 'user') continue;
    const firstPrompt = await codexFirstPrompt(file);
    if (!firstPrompt) continue;
    let st;
    try { st = await fsp.stat(file); } catch { continue; }
    rows.push({ sessionId: codexIdOf(file), mtime: st.mtimeMs, size: st.size, title: null, firstPrompt });
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  return rows;
}

async function codexFirstPrompt(file) {
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return null; }
  try {
    const len = Math.min((await fh.stat()).size, 262_144);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, 0);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('"role":"user"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const ev = codexTranslate(obj).find((e) => e.kind === 'user' && e.text.trim());
      if (ev) return ev.text.trim().slice(0, 200);
    }
    return null;
  } finally {
    await fh.close();
  }
}

const codexText = (content) => (Array.isArray(content) ? content : [])
  .map((b) => (typeof b?.text === 'string' ? b.text : ''))
  .filter(Boolean)
  .join('\n');

// Tool output is a plain string on current codex; older builds wrapped it as
// a JSON string {"output": "...", "metadata": {...}} or a {content} object.
function codexOutputText(out) {
  if (out == null) return '';
  if (typeof out === 'string') {
    if (out.startsWith('{"output"')) {
      try { return String(JSON.parse(out).output ?? out); } catch {}
    }
    return out;
  }
  if (typeof out.content === 'string') return out.content;
  if (typeof out.output === 'string') return out.output;
  return str(out.content ?? out);
}

function codexTranslate(obj) {
  const ts = obj.timestamp;
  const p = obj.payload ?? {};
  if (obj.type === 'compacted') return [{ kind: 'note', name: 'compact', text: 'context compacted', ts }];
  if (obj.type === 'event_msg') {
    if (p.type === 'token_count') {
      const last = p.info?.last_token_usage;
      if (!last?.output_tokens) return [];
      // one per model response — a distinct msgId each so the turn footer sums them
      return [{
        kind: 'usage', text: '', ts,
        msgId: `tc${obj.ordinal ?? ts}`,
        usage: { out: last.output_tokens, ctx: last.input_tokens ?? 0 },
      }];
    }
    return []; // item_completed mirrors response_items; task_started/complete
  }
  if (obj.type !== 'response_item') return []; // session_meta, turn_context, world_state, …
  switch (p.type) {
    case 'message': {
      const text = codexText(p.content);
      if (!text.trim()) return [];
      if (p.role === 'assistant') return [{ kind: 'assistant', text, ts }];
      if (p.role !== 'user') return []; // developer = harness instructions
      // harness context (environment_context, AGENTS.md, abort markers) rides
      // in as user messages. Current codex tags each message's kind; older
      // rollouts only have the leading-XML-tag tell.
      const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds;
      if (Array.isArray(kinds) ? !kinds.includes('user.text') : /^\s*<[a-z_]+>/.test(text)) return [];
      return [{ kind: 'user', text, ts }];
    }
    case 'reasoning': {
      // hosted models ship only encrypted_content plus an optional summary
      const text = (p.summary ?? []).map((b) => b?.text ?? '').filter(Boolean).join('\n\n');
      return text.trim() ? [{ kind: 'thought', text, ts }] : [];
    }
    case 'function_call':
      return [{
        kind: 'tool_use', name: p.name || 'tool', text: prettyArgs(p.arguments),
        ts, id: p.call_id, input: parseMaybe(p.arguments),
      }];
    case 'custom_tool_call': // apply_patch: `input` is the raw patch text
      return [{
        kind: 'tool_use', name: p.name || 'tool', text: typeof p.input === 'string' ? p.input : prettyArgs(p.input),
        ts, id: p.call_id, input: typeof p.input === 'string' ? { input: p.input } : p.input ?? null,
      }];
    case 'local_shell_call': {
      const cmd = p.action?.command;
      return [{
        kind: 'tool_use', name: 'shell', text: Array.isArray(cmd) ? cmd.join(' ') : str(cmd),
        ts, id: p.call_id, input: p.action ?? null,
      }];
    }
    case 'function_call_output':
    case 'custom_tool_call_output':
    case 'local_shell_call_output':
      return [{ kind: 'tool_result', text: codexOutputText(p.output), ts, id: p.call_id }];
    case 'web_search_call': {
      // server-side tool: no output record follows, so pair it here or it
      // reads as a pending (blocked) call forever
      const id = p.call_id ?? p.id ?? `ws${obj.ordinal ?? ts}`;
      const q = p.action?.query ?? p.action?.url ?? '';
      return [
        { kind: 'tool_use', name: 'web_search', text: q, ts, id, input: p.action ?? null },
        { kind: 'tool_result', text: '', ts, id },
      ];
    }
    default:
      return [];
  }
}

// ---------- pi ----------
// ~/.pi/agent/sessions/--<cwd with / → ->--/<iso-ts>_<session-id>.jsonl
// (PI_CODING_AGENT_DIR moves the agent dir). Verified against pi 1.3 (2026-10).
// Line 1 is the header {type:'session', id, cwd}; every later line is an
// entry {type, id, parentId, timestamp, …} — a tree, since /tree and fork
// navigation append a new branch onto an earlier entry. We render the file
// linearly (an abandoned branch stays visible above the new one). pi writes
// nothing until the first user message, then appends per entry.
// Correlation ladder, all but the last exact:
//   1. the session file herdr reports for the pane (its pi extension —
//      `herdr integration install pi`). Reported from launch, before the
//      file exists: missing file = "nothing yet", never a guess.
//   2. resume pin
//   3. cwd dir, created since the process started

const piAgentDir = () => process.env.PI_CODING_AGENT_DIR || path.join(HOME, '.pi', 'agent');
const piDir = (cwd) =>
  path.join(piAgentDir(), 'sessions', `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`);
const PI_FILE_RE = /^(.+)_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const piIdOf = (file) => path.basename(file).match(PI_FILE_RE)?.[2] ?? null;
// the filename stamp is the creation time, ISO with ':' and '.' folded to '-'
const piCreatedAt = (file) => {
  const ts = path.basename(file).match(PI_FILE_RE)?.[1] ?? '';
  const m = ts.match(/^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d+)Z$/);
  return m ? Date.parse(`${m[1]}:${m[2]}:${m[3]}.${m[4]}Z`) || 0 : 0;
};

// Session files in a cwd's dir, newest first (the names sort by creation).
async function piFiles(cwd) {
  let names;
  try { names = await fsp.readdir(piDir(cwd)); } catch { return []; }
  return names.filter((n) => PI_FILE_RE.test(n)).sort().reverse().map((n) => path.join(piDir(cwd), n));
}

// Newest mtime among a session dir's files. The dir's own mtime only moves
// when a file is added, so a session resumed for days would read as stale.
export async function newestMtime(dir, keep = (n) => n.endsWith('.jsonl')) {
  let names;
  try { names = await fsp.readdir(dir); } catch { return 0; }
  let newest = 0;
  await Promise.all(names.filter(keep).map(async (n) => {
    const st = await fsp.stat(path.join(dir, n)).catch(() => null);
    if (st?.isFile() && st.mtimeMs > newest) newest = st.mtimeMs;
  }));
  return newest;
}

// Folders pi and grok have sessions in, for the launcher's places — a
// folder only ever driven by pi has no ~/.claude/projects entry. pi's dir
// name is lossy ('/' and '-' both fold to '-'), so the cwd comes from the
// newest file's header line; grok's is plain URL-encoding.
const piCwdCache = new Map(); // session file -> cwd|null
async function piCwdOf(file) {
  if (piCwdCache.has(file)) return piCwdCache.get(file);
  let cwd = null;
  try {
    const fh = await fsp.open(file, 'r');
    try {
      const { bytesRead, buffer } = await fh.read(Buffer.alloc(4096), 0, 4096, 0);
      const line = buffer.toString('utf8', 0, bytesRead).split('\n')[0];
      const head = JSON.parse(line);
      if (head?.type === 'session' && typeof head.cwd === 'string') cwd = head.cwd;
    } finally { await fh.close(); }
  } catch {}
  piCwdCache.set(file, cwd);
  return cwd;
}

export async function sessionPlaces() {
  const out = [];
  const dirsOf = async (base) => {
    try {
      return (await fsp.readdir(base, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch { return []; }
  };
  const piBase = path.join(piAgentDir(), 'sessions');
  await Promise.all((await dirsOf(piBase)).map(async (name) => {
    const dir = path.join(piBase, name);
    let files;
    try { files = (await fsp.readdir(dir)).filter((n) => n.endsWith('.jsonl')).sort().reverse(); } catch { return; }
    if (!files.length) return;
    const cwd = await piCwdOf(path.join(dir, files[0]));
    if (cwd) out.push({ dir: cwd, lastActive: await newestMtime(dir) });
  }));
  const grokBase = path.join(HOME, '.grok', 'sessions');
  await Promise.all((await dirsOf(grokBase)).map(async (name) => {
    let cwd;
    try { cwd = decodeURIComponent(name); } catch { return; }
    if (!path.isAbsolute(cwd)) return;
    const dir = path.join(grokBase, name);
    // grok keeps a folder per session; fall back to the dir's own stamp
    const st = await fsp.stat(dir).catch(() => null);
    out.push({ dir: cwd, lastActive: Math.max(await newestMtime(dir, () => true), st?.mtimeMs ?? 0) });
  }));
  return out;
}

async function piFindSession(cwd, hints = {}) {
  const reported = hints.agentSessionId;
  if (typeof reported === 'string' && path.isAbsolute(reported)) {
    return fs.existsSync(reported) ? { file: reported, sessionId: piIdOf(reported) } : null;
  }
  const files = await piFiles(cwd);
  if (hints.sessionId) {
    const f = files.find((x) => piIdOf(x) === hints.sessionId);
    if (f) return { file: f, sessionId: hints.sessionId };
  }
  // Guess: among files created since the process started, the most recently
  // WRITTEN. Not the newest name — the stamp is when pi created the session
  // in memory, but the file only lands on the first message, so a headless
  // `pi -p` run in the same cwd can carry a newer stamp than the pane's own
  // session and would otherwise hold the binding forever.
  const exclude = hints.exclude ?? new Set();
  const cutoff = hints.startedAfter ? hints.startedAfter - 120_000 : null;
  let best = null;
  for (const f of files) {
    if (exclude.has(piIdOf(f))) continue;
    if (cutoff != null && piCreatedAt(f) < cutoff) break; // newest-first
    let mtime = 0;
    try { mtime = (await fsp.stat(f)).mtimeMs; } catch { continue; }
    if (!best || mtime > best.mtime) best = { file: f, mtime };
  }
  return best ? { file: best.file, sessionId: piIdOf(best.file) } : null;
}

// Resumable-session inventory for a cwd, newest first. Title is the
// /name-set display name (session_info entries; last wins).
export async function listPiSessions(cwd, { limit = 20 } = {}) {
  const rows = [];
  for (const file of await piFiles(cwd)) {
    if (rows.length >= limit) break;
    let st;
    try { st = await fsp.stat(file); } catch { continue; }
    const { firstPrompt, title } = await piHeadInfo(file);
    if (!firstPrompt) continue;
    rows.push({ sessionId: piIdOf(file), mtime: st.mtimeMs, size: st.size, title, firstPrompt });
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  return rows;
}

async function piHeadInfo(file) {
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return { firstPrompt: null, title: null }; }
  try {
    const size = (await fh.stat()).size;
    const read = async (pos, len) => {
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, pos);
      return buf.toString('utf8').split('\n');
    };
    let firstPrompt = null;
    for (const line of await read(0, Math.min(size, 131_072))) {
      if (!line.includes('"role":"user"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const ev = piTranslate(obj).find((e) => e.kind === 'user' && e.text.trim());
      if (ev) { firstPrompt = ev.text.trim().slice(0, 200); break; }
    }
    let title = null;
    const tailLen = Math.min(size, 131_072);
    const tail = await read(size - tailLen, tailLen);
    for (let i = tail.length - 1; i >= 0 && !title; i -= 1) {
      if (!tail[i].includes('"session_info"')) continue;
      try { title = JSON.parse(tail[i]).name ?? null; } catch {}
    }
    return { firstPrompt, title };
  } finally {
    await fh.close();
  }
}

const piText = (content) => (typeof content === 'string' ? content : (Array.isArray(content) ? content : [])
  .map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : ''))
  .filter(Boolean)
  .join('\n'));

// The pictures in a pi record: a tool that returns images (an MCP look, a
// read of a png) and a prompt with a paste both carry them as base64 blocks
// in the record itself, and pi's TUI paints them inline. Handed on as
// transient `media` — readEvents writes them out and leaves `images: [path]`.
// Named <utc stamp>-<entry id>-<n>, so a session's folder sorts in order.
function piMedia(obj, content) {
  if (!Array.isArray(content)) return {};
  const stamp = String(obj.timestamp ?? '').replace(/\.\d+Z?$/, '').replace(/[-:]/g, '').replace('T', '-');
  const media = [];
  for (const b of content) {
    if (b?.type !== 'image' || typeof b.data !== 'string' || !b.data) continue;
    media.push({ name: `${stamp || 'img'}-${obj.id ?? 'x'}-${media.length + 1}`, mime: b.mimeType, data: b.data });
  }
  return media.length ? { media } : {};
}

function piTranslate(obj) {
  const ts = obj.timestamp;
  switch (obj.type) {
    case 'compaction':
      return [{ kind: 'note', name: 'compact', text: 'context compacted', ts }];
    case 'branch_summary':
      return [{ kind: 'note', name: 'branch', text: obj.summary ? `branch summary: ${obj.summary}` : 'switched branch', ts }];
    case 'custom_message': {
      // extension-injected context; display:false is hidden in pi's TUI too
      const text = obj.display ? piText(obj.content) : '';
      return text.trim() ? [{ kind: 'note', name: obj.customType ?? 'extension', text, ts }] : [];
    }
    case 'message':
      break;
    default:
      return []; // session header, model/thinking changes, labels, custom state, …
  }
  const m = obj.message ?? {};
  switch (m.role) {
    case 'user': {
      const text = piText(m.content);
      return text.trim() ? [{ kind: 'user', text, ts, ...piMedia(obj, m.content) }] : [];
    }
    case 'assistant': {
      const u = m.usage;
      // model + thinking level ride along for the header readout, as
      // `provider/id` — the form pi's own /model takes
      const meta = u?.output
        ? {
            msgId: obj.id,
            usage: { out: u.output, ctx: (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) },
            ...(m.model ? { model: m.provider ? `${m.provider}/${m.model}` : m.model } : {}),
            ...(typeof m.thinkingLevel === 'string' ? { effort: m.thinkingLevel } : {}),
          }
        : {};
      const out = [];
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === 'text' && b.text?.trim()) out.push({ kind: 'assistant', text: b.text, ts, ...meta });
        else if (b.type === 'thinking' && b.thinking?.trim()) out.push({ kind: 'thought', text: b.thinking, ts, ...meta });
        else if (b.type === 'toolCall') {
          out.push({ kind: 'tool_use', name: b.name || 'tool', text: prettyArgs(b.arguments), ts, id: b.id, input: b.arguments ?? null, ...meta });
        }
      }
      // aborted/errored turns end with no text — say why instead of going silent
      if (m.stopReason === 'aborted') out.push({ kind: 'note', name: 'aborted', text: 'turn interrupted', ts });
      else if (m.stopReason === 'error') out.push({ kind: 'note', name: 'error', text: m.errorMessage || 'model error', ts });
      if (!out.length && meta.usage) out.push({ kind: 'usage', text: '', ts, ...meta });
      return out;
    }
    case 'toolResult':
      return [{ kind: 'tool_result', text: piText(m.content), ts, id: m.toolCallId, ...piMedia(obj, m.content) }];
    case 'bashExecution': {
      // the user's own `!cmd` from pi's composer — paired so it renders as a
      // finished tool call rather than a pending (blocked) one
      const id = `bash${obj.id}`;
      const status = m.cancelled ? '\n[cancelled]' : m.exitCode ? `\n[exit ${m.exitCode}]` : '';
      return [
        { kind: 'tool_use', name: 'bash', text: m.command ?? '', ts, id, input: { command: m.command } },
        { kind: 'tool_result', text: `${m.output ?? ''}${status}`, ts, id },
      ];
    }
    default:
      return []; // system prompt snapshot, custom, branch/compaction summaries
  }
}

// ---------- shared ----------

function str(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => {
      if (b?.type === 'text') return b.text;
      // a Read of a picture or a PDF comes back as base64: megabytes of it
      // stringified into the transcript (half of all Read results, measured
      // 2026-12-13). Say what it was; the step row already opens the file.
      if (b?.type === 'image' || b?.type === 'document') {
        const src = b.source ?? {};
        const kb = typeof src.data === 'string' ? Math.max(1, Math.round((src.data.length * 3) / 4 / 1024)) : null;
        return `[${b.type}${src.media_type ? ` ${src.media_type}` : ''}${kb !== null ? `, ${kb} KB` : ''}]`;
      }
      return JSON.stringify(b);
    }).join('\n');
  }
  return content == null ? '' : JSON.stringify(content, null, 1);
}

function parseMaybe(v) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
}

function prettyArgs(args) {
  if (args == null) return '';
  let v = args;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return v; } }
  return JSON.stringify(v, null, 1);
}

// What a session is about, for the roster row: the harness's own title when
// it earned one, else the first prompt. Bounded head/tail reads only.
async function grokDescribe(file) {
  let title = null;
  try {
    const s = JSON.parse(await fsp.readFile(path.join(path.dirname(file), 'summary.json'), 'utf8'));
    title = s.generated_title ?? s.session_summary ?? null;
  } catch {}
  return { title, firstPrompt: await grokFirstPrompt(file) };
}

// Session controls for the command deck (web F-bar, Capra strip). `verb` is
// the shared vocabulary the clients lay out (fixed slots, so muscle memory
// survives switching agents); everything else is this harness's spelling:
//   send    slash text the client fires through its normal composer path
//           (bubble, dialog mirror, residue salvage all come for free)
//   ui      a first-class client panel instead (rewind card, resume card,
//           mode picker) — the client owns the flow
//   values  a pick list; fired as `${send} ${value}`
//   arg     optional free-text argument, appended when given
//   effect  'session' = the pane moves to a new session file
// Verified live against claude 2.1.312: /clear aliases reset/new. In the
// interactive TUI `/effort <level>` applies now AND saves the level as that
// model's default (settings.json modelSettings.<model>.effortLevel) — same
// as typing it, there's no session-only spelling. `/model <alias>` likewise
// switches now and saves the default (bare `/model` would open claude's own
// picker — the deck lists the 2.1.312 aliases instead).
const CLAUDE_COMMANDS = [
  { verb: 'new', label: 'new', send: '/clear', effect: 'session', desc: 'empty context; the old session stays resumable' },
  { verb: 'rewind', label: 'rewind', ui: 'rewind', desc: 'roll code and/or conversation back to a checkpoint' },
  { verb: 'resume', label: 'resume', ui: 'resume', desc: 'reopen a past session from this folder' },
  { verb: 'compact', label: 'compact', send: '/compact', arg: 'focus (optional)', desc: 'summarize the conversation to free context' },
  { verb: 'effort', label: 'effort', send: '/effort', values: ['low', 'medium', 'high', 'xhigh', 'max'], desc: 'applies now; claude also saves it as this model’s default' },
  { verb: 'perms', label: 'perms', ui: 'mode', desc: 'permission mode' },
  { verb: 'model', label: 'model', send: '/model', values: ['fable', 'opus', 'sonnet', 'haiku'], desc: 'switches now; claude also saves it as your default' },
  { verb: 'context', label: 'context', send: '/context', desc: 'what is filling the context window' },
];

// pi's deck. /thinking and /model with an argument apply directly; a bare
// /model would open its selector UI, so the pick list is the catalogue pi
// has already fetched (models-store.json), as `provider/id`. Read per
// request: the store changes when pi learns a provider, not on upgrade.
// Providers written by hand in models.json (another box's router) never
// reach that store, so their models are appended from the file itself.
const PI_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
async function piModels() {
  const ids = [];
  try {
    const store = JSON.parse(await fsp.readFile(path.join(piAgentDir(), 'models-store.json'), 'utf8'));
    ids.push(...Object.entries(store).flatMap(([provider, v]) =>
      (Array.isArray(v?.models) ? v.models : []).map((mm) => `${mm.provider ?? provider}/${mm.id}`).filter((x) => !x.endsWith('/undefined'))));
  } catch { /* no store yet */ }
  try {
    const custom = JSON.parse(await fsp.readFile(path.join(piAgentDir(), 'models.json'), 'utf8'));
    for (const [provider, v] of Object.entries(custom?.providers ?? {})) {
      for (const mm of Array.isArray(v?.models) ? v.models : []) if (mm?.id) ids.push(`${provider}/${mm.id}`);
    }
  } catch { /* no hand-written providers */ }
  // the store repeats entries (one per fetch); keep first-seen order
  return [...new Set(ids)];
}
async function piCommands() {
  const models = await piModels();
  return [
    { verb: 'new', label: 'new', send: '/new', effect: 'session', desc: 'start a new session; this one stays resumable' },
    { verb: 'resume', label: 'resume', ui: 'resume', desc: 'reopen a past session from this folder' },
    { verb: 'compact', label: 'compact', send: '/compact', desc: 'summarize the conversation to free context' },
    { verb: 'effort', label: 'thinking', send: '/thinking', values: PI_THINKING, desc: 'thinking level for this session' },
    ...(models.length ? [{ verb: 'model', label: 'model', send: '/model', values: models, desc: 'switches now, this session only' }] : []),
  ];
}

const ADAPTERS = {
  grok: { find: grokFindSession, translate: grokTranslate, describe: grokDescribe },
  claude: {
    find: claudeFindSession,
    translate: claudeTranslate,
    describe: async (file) => ({ title: await lastAiTitle(file), firstPrompt: await firstUserPrompt(file) }),
    commands: CLAUDE_COMMANDS,
  },
  codex: {
    find: codexFindSession,
    translate: codexTranslate,
    describe: async (file) => ({ title: null, firstPrompt: await codexFirstPrompt(file) }),
  },
  pi: { find: piFindSession, translate: piTranslate, describe: piHeadInfo, commands: piCommands },
};

/** Epoch ms of the newest real conversation turn (you or the agent) in a
 *  transcript, scanning back from the tail. File mtime is NOT activity:
 *  claude appends untimestamped bookkeeping (bridge-session, atis-latch…)
 *  to idle transcripts, which used to float day-old chats to the top. */
export async function lastTurnAt(adapter, file) {
  if (!adapter?.translate) return null;
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return null; }
  try {
    const size = (await fh.stat()).size;
    const len = Math.min(size, 262_144);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      let obj;
      try { obj = JSON.parse(lines[i]); } catch { continue; }
      let evs;
      try { evs = adapter.translate(obj); } catch { continue; }
      for (const ev of evs ?? []) {
        if ((ev.kind === 'user' || ev.kind === 'assistant' || ev.kind === 'command') && ev.ts) {
          const ms = Date.parse(ev.ts);
          if (ms) return ms;
        }
      }
    }
    return null;
  } finally {
    await fh.close();
  }
}

export function adapterFor(agentName) {
  return ADAPTERS[agentName] ?? null;
}

// Walk a normalized-event transcript backwards looking for a tool_use with no
// result — the file-tier of blocked classification, shared by claude (which
// flushed AskUserQuestion before blocking through 2.1.34x; 2.1.346 writes the
// call only with its result, so its questions come off the screen), grok (which
// streams the pending tool_call to updates.jsonl at permission time) and
// codex (whose function_call lands in the rollout before its approval).
export function classifyBlocked(events) {
  const resultIds = new Set();
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e.kind === 'tool_result') {
      if (e.id) resultIds.add(e.id);
      continue;
    }
    if (e.kind === 'tool_use') {
      if (e.id && resultIds.has(e.id)) return { kind: 'unknown' }; // last tool finished
      // claude: AskUserQuestion; grok: ask_user_question — same input shape
      const bare = (e.name ?? '').toLowerCase().replace(/[^a-z]/g, '');
      if (bare === 'askuserquestion' && Array.isArray(e.input?.questions)) {
        return { kind: 'ask', questions: e.input.questions };
      }
      if (bare === 'exitplanmode') {
        return { kind: 'plan', plan: typeof e.input?.plan === 'string' ? e.input.plan : '' };
      }
      return { kind: 'permission', tool: e.name ?? 'tool', detail: e.text ?? '' };
    }
    if (e.kind === 'assistant' || e.kind === 'user') return { kind: 'unknown' };
  }
  return { kind: 'unknown' };
}

// Read a transcript file from byte `offset`; returns translated events plus
// the new offset (only counting complete lines, so callers can resume).
// `reset: true` means the file shrank under us (rewind/compaction rewrote
// it) — the returned events restart from byte 0, so a tailing caller must
// reload rather than append them.
/**
 * readEvents from 0, but incremental: the translated events of a session
 * file are kept per file and only the bytes appended since the last call
 * are parsed. A 14 MB claude transcript re-parsed on every open was 0.2–0.3 s
 * of server time before the first byte left (2026-10-20). A file that shrank
 * (rewind/compaction) is re-read from scratch. Bounded: the newest 24 files.
 */
const parsed = new Map(); // file → { offset, tail, events }
/** forget every parsed transcript (their extracted pictures were swept) */
export function forgetParsed() { parsed.clear(); }
const PARSED_MAX = 24;
const parsing = new Map(); // file → the read in flight (one at a time per file)
export function readEventsCached(adapter, file) {
  // Two overlapping calls would both read from the same offset and both
  // append the same new events (the watch polling while the phone opens the
  // pane): queue per file, so the second sees the first one's offset.
  const run = (parsing.get(file) ?? Promise.resolve()).catch(() => {}).then(() => readEventsCachedOne(adapter, file));
  parsing.set(file, run);
  const done = () => { if (parsing.get(file) === run) parsing.delete(file); };
  run.then(done, done);
  return run;
}
async function readEventsCachedOne(adapter, file) {
  const hit = parsed.get(file);
  if (hit) {
    const r = await readEvents(adapter, file, hit.offset, { tail: hit.tail });
    if (!r.reset) {
      if (r.events.length) {
        hit.events = hit.events.concat(r.events);
        hit.offset = r.offset;
        hit.tail = r.tail;
      }
      parsed.delete(file);
      parsed.set(file, hit); // most recently used last
      return { events: hit.events, offset: hit.offset };
    }
    parsed.delete(file);
  }
  const r = await readEvents(adapter, file, 0);
  parsed.set(file, { offset: r.offset, tail: r.tail, events: r.events });
  while (parsed.size > PARSED_MAX) parsed.delete(parsed.keys().next().value);
  return { events: r.events, offset: r.offset };
}

// "The file shrank" is not the only way a resume offset goes stale: a rewind
// to a smaller checkpoint followed by enough new lines to grow PAST the
// offset before the next read looks like plain growth, and the tail would be
// appended mid-line onto events that no longer exist. So every result also
// carries `tail`, the last bytes before its offset; a caller that hands it
// back gets a cheap 64-byte compare at offset-N, and a mismatch is a reset.
const TAIL_N = 64;
export async function readEvents(adapter, file, offset = 0, { tail } = {}) {
  let fh;
  try { fh = await fsp.open(file, 'r'); } catch { return { events: [], offset, tail }; }
  let reset = false;
  try {
    const size = (await fh.stat()).size;
    if (size < offset) { offset = 0; reset = true; } // truncated/rotated
    else if (offset > 0 && tail?.length) {
      const n = Math.min(tail.length, offset);
      const probe = Buffer.alloc(n);
      await fh.read(probe, 0, n, offset - n);
      if (!probe.equals(tail.subarray(tail.length - n))) { offset = 0; reset = true; } // rewritten in place
    }
    if (reset) tail = undefined;
    if (size === offset) return { events: [], offset, reset, tail };
    const buf = Buffer.alloc(size - offset);
    await fh.read(buf, 0, buf.length, offset);
    const text = buf.toString('utf8');
    const lastNl = text.lastIndexOf('\n');
    if (lastNl === -1) return { events: [], offset, reset, tail };
    const events = [];
    for (const line of text.slice(0, lastNl).split('\n')) {
      if (!line.trim()) continue;
      try { events.push(...adapter.translate(JSON.parse(line))); } catch {}
    }
    // pictures a record carried inline → files the viewer can open
    if (events.some((e) => e?.media)) await materializeMedia(file, events);
    const consumed = Buffer.byteLength(text.slice(0, lastNl + 1));
    // a copy, not a subarray: a view would pin the whole file buffer
    const newTail = consumed >= TAIL_N
      ? Buffer.from(buf.subarray(consumed - TAIL_N, consumed))
      : Buffer.concat([tail ?? Buffer.alloc(0), buf.subarray(0, consumed)]).subarray(-TAIL_N);
    return { events, offset: offset + consumed, reset, tail: Buffer.from(newTail) };
  } finally {
    await fh.close();
  }
}
