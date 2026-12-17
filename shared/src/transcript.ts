import type { Item } from './types';

/** timestamps below this are local monotonic counters, not epoch ms */
export const EPOCH_MS = 1e12;

export type Step =
  | { type: 'thought'; key: number; text: string }
  | { type: 'tool'; key: number; name: string; id?: string; input: unknown; args: string; result: string | null; at: number }
  | { type: 'result'; key: number; text: string };

export type Node =
  | { type: 'item'; key: string; item: Item }
  | { type: 'group'; key: string; steps: Step[]; startAt: number; endAt: number }
  | { type: 'meta'; key: string; dur: number | null; tok: number; ctx: number | null }
  | { type: 'command'; key: string; name: string; args: string; out: string; err: string }
  | { type: 'files'; key: string; files: string[]; caption: string; attach: boolean; proactive: boolean }
  | Asked;

/** A question the agent put to the user (AskUserQuestion) and what came back.
 *  The TUI prints "Answered Claude's questions: Q → A"; folded into an
 *  activity group, the one exchange of the turn that was a decision vanished. */
export type Asked = {
  type: 'asked';
  key: string;
  /** pending: still up (older claude and grok write the call before it is
   *  answered; claude 2.1.346 only with its result) */
  state: 'pending' | 'answered' | 'declined';
  qa: { header: string; q: string; a: string | null }[];
  /** what the user said instead, when they declined with a reason */
  note: string;
};

/**
 * Collapse each run of thought/tool_use/tool_result events into one activity
 * group (results paired to their calls by id), and append a stats footer
 * (elapsed · tokens · context) after each finished turn. Turn = user prompt
 * up to the next one; stats only render when the session file carries real
 * timestamps/usage.
 */
export function buildNodes(items: Item[], working: boolean): Node[] {
  const nodes: Node[] = [];
  const sentIds = new Set<string>(); // SendUserFile calls — their receipts aren't worth a row
  const asked = new Map<string, Asked>(); // open questions, by call id
  let group: { key: string; steps: Step[]; startAt: number; endAt: number } | null = null;
  let turn: {
    key: string;
    startAt: number;
    endAt: number;
    out: Map<string, number>;
    ctx: number | null;
    sawWork: boolean;
  } | null = null;

  let held: Node[] = []; // picture cards waiting for their group to close
  const flushGroup = () => {
    if (group) nodes.push({ type: 'group', ...group });
    group = null;
    // several results of one group (parallel Reads of screenshots): one grid,
    // not a column of full-size singles
    const first = held[0];
    if (first?.type === 'files') {
      const files = held.flatMap((n) => (n.type === 'files' ? n.files : []));
      nodes.push({ ...first, files });
    }
    held = [];
  };
  const flushTurn = () => {
    if (!turn) return;
    const dur =
      turn.startAt > EPOCH_MS && turn.endAt > turn.startAt ? turn.endAt - turn.startAt : null;
    let tok = 0;
    turn.out.forEach((n) => (tok += n));
    if (turn.sawWork && ((dur !== null && dur >= 1000) || tok > 0)) {
      nodes.push({ type: 'meta', key: `t${turn.key}`, dur, tok, ctx: turn.ctx });
    }
    turn = null;
  };

  // pictures a record carried inline (pi paints a tool's images in its TUI):
  // shown where they happened, as the same thumbnail card a sent file gets
  // — right after the step that produced them. A group with calls still out
  // (parallel tool calls) keeps the card until they are back: closing it
  // early would strand their results in a second group.
  const pushPics = (e: { images?: string[] }, key: number | string) => {
    if (!e.images?.length) return;
    held.push({ type: 'files', key: `i${key}`, files: e.images, caption: '', attach: false, proactive: false });
    if (!group?.steps.some((s) => s.type === 'tool' && s.result === null)) flushGroup();
  };

  for (const it of items) {
    const isPrompt = it.type === 'mine' || (it.type === 'event' && it.ev.kind === 'user');

    if (isPrompt) {
      flushGroup();
      flushTurn();
      turn = {
        key: it.type === 'mine' ? `m${it.mine.key}` : `e${it.key}`,
        startAt: it.at,
        endAt: it.at,
        out: new Map(),
        ctx: null,
        sawWork: false,
      };
      nodes.push({ type: 'item', key: turn.key, item: it });
      if (it.type === 'event') pushPics(it.ev, it.key);
      continue;
    }

    if (it.type !== 'event') continue; // exhaustive: mine items were prompts
    const e = it.ev;
    const key = it.key;

    // slash commands sit outside the turn: no sawWork, no stats
    if (e.kind === 'command' || e.kind === 'command_out' || e.kind === 'command_err') {
      flushGroup();
      if (e.kind === 'command') {
        nodes.push({ type: 'command', key: `c${key}`, name: e.name ?? '', args: e.text, out: '', err: '' });
      } else {
        let prev = nodes[nodes.length - 1];
        // /compact's stdout lands after its own boundary note — reach back
        // over that note (only that one: any other note means the pill
        // before it isn't ours) so the output joins its pill
        const before = nodes[nodes.length - 2];
        if (
          prev?.type === 'item' &&
          prev.item.type === 'event' &&
          prev.item.ev.kind === 'note' &&
          prev.item.ev.name === 'compact' &&
          before?.type === 'command'
        ) {
          prev = before;
        }
        if (prev?.type !== 'command') {
          prev = { type: 'command', key: `c${key}`, name: '', args: '', out: '', err: '' };
          nodes.push(prev);
        }
        const field = e.kind === 'command_out' ? 'out' : 'err';
        prev[field] += (prev[field] ? '\n' : '') + e.text;
      }
      continue;
    }

    if (turn) {
      if (it.at > EPOCH_MS && it.at > turn.endAt) turn.endAt = it.at;
      if (e.usage) {
        const id = e.msgId ?? `k${key}`;
        turn.out.set(id, Math.max(turn.out.get(id) ?? 0, e.usage.out));
        turn.ctx = e.usage.ctx;
      }
      if (e.kind !== 'interrupted' && e.kind !== 'usage') turn.sawWork = true;
    }

    // pure accounting (grok's per-turn token totals) — nothing to render
    if (e.kind === 'usage') continue;

    // claude's SendUserFile: the agent handing over a file — that's the reply,
    // not plumbing, so it breaks out of the activity group as its own card
    if (e.kind === 'tool_use' && e.name === 'SendUserFile') {
      const sent = sentFiles(e.input);
      if (sent) {
        flushGroup();
        if (e.id) sentIds.add(e.id);
        nodes.push({ type: 'files', key: `f${key}`, ...sent });
        continue;
      }
    }
    if (e.kind === 'tool_result' && e.id && sentIds.has(e.id)) continue;

    // a question to the user and its answer: a decision, not plumbing
    if (e.kind === 'tool_use' && isAskTool(e.name)) {
      const qa = askedQuestions(e.input);
      if (qa.length) {
        flushGroup();
        const node: Asked = { type: 'asked', key: `q${key}`, state: 'pending', qa, note: '' };
        if (e.id) asked.set(e.id, node);
        nodes.push(node);
        continue;
      }
    }
    if (e.kind === 'tool_result' && e.id && asked.has(e.id)) {
      answerAsked(asked.get(e.id)!, e.text, e.answers, e.error === true);
      asked.delete(e.id);
      continue;
    }

    if (e.kind === 'thought' || e.kind === 'tool_use' || e.kind === 'tool_result') {
      if (e.kind === 'tool_result' && e.id && group) {
        const call = group.steps.find(
          (s): s is Step & { type: 'tool' } => s.type === 'tool' && s.id === e.id && s.result === null,
        );
        if (call) {
          call.result = e.text;
          group.endAt = Math.max(group.endAt, it.at);
          pushPics(e, key);
          continue;
        }
      }
      if (!group) group = { key: `g${key}`, steps: [], startAt: it.at, endAt: it.at };
      group.endAt = Math.max(group.endAt, it.at);
      if (e.kind === 'thought') group.steps.push({ type: 'thought', key, text: e.text });
      else if (e.kind === 'tool_use') {
        group.steps.push({
          type: 'tool',
          key,
          name: e.name ?? 'tool',
          id: e.id,
          input: e.input,
          args: e.text,
          result: null,
          at: it.at,
        });
      } else group.steps.push({ type: 'result', key, text: e.text });
      pushPics(e, key);
      continue;
    }

    flushGroup();
    nodes.push({ type: 'item', key: `e${key}`, item: it });
    pushPics(e, key);
  }
  flushGroup();
  if (!working) flushTurn();
  return nodes;
}

const isAskTool = (name?: string) => (name ?? '').toLowerCase().replace(/[^a-z]/g, '') === 'askuserquestion';

function askedQuestions(input: unknown): Asked['qa'] {
  const qs = (input as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(qs)) return [];
  return qs
    .map((q) => q as { question?: unknown; header?: unknown })
    .filter((q) => typeof q?.question === 'string' && q.question)
    .map((q) => ({ header: typeof q.header === 'string' ? q.header : '', q: q.question as string, a: null }));
}

const DECLINED = /^(Error: )?(The user doesn't want to proceed|User rejected|User declined)/;

/** Fill an asked node from its tool result. Structured answers when the
 *  harness ships them (claude's toolUseResult), else read back out of the
 *  result text, which quotes each pair: "Question"="Answer", "Q2"="A2". */
export function answerAsked(node: Asked, text: string, answers: Record<string, string> | undefined, error: boolean): void {
  if (error || DECLINED.test(text)) {
    node.state = 'declined';
    node.note = text.match(/the user said:\s*\n([\s\S]*?)(?:\n\s*\n|$)/)?.[1]?.trim() ?? '';
    return;
  }
  node.state = 'answered';
  const at = node.qa.map((x) => text.indexOf(`"${x.q}"="`));
  node.qa.forEach((x, i) => {
    const own = answers?.[x.q];
    if (typeof own === 'string') {
      x.a = own;
      return;
    }
    if (at[i] < 0) return;
    const from = at[i] + x.q.length + 4;
    // up to the next quoted pair, or the closing quote of the last one
    const next = at.slice(i + 1).find((n) => n > from);
    const end = next !== undefined ? text.lastIndexOf('"', next - 1) : text.lastIndexOf('"');
    if (end >= from) x.a = text.slice(from, end);
  });
  // an unfamiliar result shape (another harness): one question, one answer
  if (node.qa.length === 1 && node.qa[0].a === null && text.trim()) node.qa[0].a = firstLine(text).slice(0, 300);
}

/** SendUserFile's input → what the card shows; null when it isn't one */
export function sentFiles(
  input: unknown,
): { files: string[]; caption: string; attach: boolean; proactive: boolean } | null {
  const i = (input ?? {}) as Record<string, unknown>;
  const files = Array.isArray(i.files) ? i.files.filter((f): f is string => typeof f === 'string' && !!f) : [];
  if (!files.length) return null;
  return {
    files,
    caption: typeof i.caption === 'string' ? i.caption : '',
    attach: i.display === 'attach',
    proactive: i.status === 'proactive',
  };
}

const IMG_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i;

/** worth an inline thumbnail (by extension — the card renders before any stat) */
export function isImagePath(p: string): boolean {
  return IMG_EXT.test(p);
}

/** One picture the transcript drew, in reading order, with what was going on
 *  around it: the viewer pages through these instead of the file's folder. */
export type Pic = {
  /** this occurrence (a file can be shown twice): node key + its slot */
  id: string;
  path: string;
  /** the prompt of the turn it landed in, first line */
  prompt: string;
  /** its card's caption, else the last thing the agent said before it */
  note: string;
};
export const picId = (nodeKey: string, slot: number) => `${nodeKey}:${slot}`;

/** Every inline thumbnail of a transcript (sent files, pictures a record
 *  carried), top to bottom. Attach-only cards draw no picture, so have none. */
export function picStream(nodes: Node[]): Pic[] {
  const out: Pic[] = [];
  const line = (t: string, n: number) => firstLine(t).slice(0, n);
  let prompt = '';
  let said = '';
  for (const n of nodes) {
    if (n.type === 'item') {
      const it = n.item;
      if (it.type === 'mine') {
        prompt = line(it.mine.text, 160);
        said = '';
      } else if (it.ev.kind === 'user') {
        prompt = line(it.ev.text, 160);
        said = '';
      } else if (it.ev.kind === 'assistant' && it.ev.text.trim()) {
        said = line(it.ev.text, 240);
      }
    } else if (n.type === 'files' && !n.attach) {
      n.files.forEach((path, slot) => {
        if (isImagePath(path)) out.push({ id: picId(n.key, slot), path, prompt, note: n.caption || said });
      });
    }
  }
  return out;
}

export function baseName(p: string): string {
  return p.split('/').filter(Boolean).pop() ?? p;
}

export function clip(text: string): string {
  return text.length > 20_000 ? `${text.slice(0, 20_000)}\n… [truncated]` : text;
}

export function firstLine(text: string): string {
  const l = text.trimStart();
  const nl = l.indexOf('\n');
  return nl === -1 ? l : l.slice(0, nl);
}

/** last two path segments — enough to recognize a file in a step row */
function shortPath(p: string): string {
  return p.split('/').filter(Boolean).slice(-2).join('/');
}

/** the file a tool call touched, when it's unambiguous — powers tap-to-view.
 *  Covers claude tool names (CamelCase) and grok's (snake_case). */
export function stepFile(name: string, input: unknown): string | null {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  switch (name) {
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
    case 'read_file':
    case 'write':
    case 'search_replace':
      return s(i.file_path) || s(i.path) || s(i.notebook_path) || s(i.target_file) || null;
    default:
      return null;
  }
}

/** one-line gist of a tool call — the command, the file, the pattern */
export function stepSummary(name: string, input: unknown, args: string): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' ? v : '');
  switch (name) {
    case 'Bash':
    case 'run_terminal_command':
      return firstLine(s(i.command)) || s(i.description);
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
    case 'read_file':
    case 'write':
    case 'search_replace':
      return shortPath(s(i.file_path) || s(i.path) || s(i.notebook_path) || s(i.target_file));
    case 'Grep':
    case 'Glob':
    case 'grep': {
      const where = shortPath(s(i.path) || s(i.glob));
      return [s(i.pattern), where].filter(Boolean).join(' in ');
    }
    case 'list_dir':
      return shortPath(s(i.target_directory));
    case 'Agent':
    case 'Task':
    case 'spawn_subagent':
      return s(i.description) || firstLine(s(i.prompt)).slice(0, 100);
    case 'WebFetch':
    case 'web_fetch':
      return s(i.url);
    case 'WebSearch':
      return s(i.query);
    case 'Skill':
      return [s(i.skill), s(i.args)].filter(Boolean).join(' ');
    case 'TodoWrite':
    case 'todo_write':
      return 'update todo list';
    case 'AskUserQuestion':
    case 'ask_user_question': {
      const qs = i.questions;
      const q = Array.isArray(qs) ? (qs[0] as { question?: string })?.question : '';
      return s(q) || 'ask a question';
    }
    case 'SendMessage':
      return [s(i.to) && `→ ${s(i.to)}`, s(i.summary) || firstLine(s(i.message))].filter(Boolean).join(' · ');
    case 'SendFeedback':
      return s(i.title) || s(i.type);
    case 'ExitPlanMode':
      return firstLine(s(i.plan)).replace(/^#+\s*/, '') || 'present the plan';
    default: {
      const first = Object.values(i).find((v) => typeof v === 'string' && v.trim());
      if (first) return firstLine(first as string);
      // a tool that takes no arguments (ListAgents, EnterPlanMode): the name says it all
      return /^\s*(\{\s*\})?\s*$/.test(args) ? '' : firstLine(args);
    }
  }
}

/** The name a step row shows. MCP tools arrive as mcp__<server>__<tool>
 *  ("mcp__claude_ai_Gmail__search_threads", 15% of all calls measured
 *  2026-12-13), which pushes the gist off a phone row: "Gmail · search_threads". */
export function stepLabel(name: string): string {
  const m = name.match(/^mcp__(.+?)__(.+)$/);
  if (!m) return name;
  return `${m[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')} · ${m[2]}`;
}

/**
 * What a group that is still running says in its head: the step in flight, in
 * the agent's own words where it gave some (a Bash `description` is the line
 * the TUI prints above the command), and when that step began, so the head
 * can count up from there. The head used to show the first-to-last-record
 * span, which stops moving the moment a call is written: a 5-minute Bash sat
 * under "Bash… 25s" and read as finished (2026-12-14).
 */
export function liveStep(node: Node & { type: 'group' }): { name: string; gist: string; since: number | null } {
  // the newest call still out. Only the trailing run of calls counts
  // (parallel calls answer in any order); a harness that writes results as
  // their own steps, without ids, never marks a call answered
  let last: (Step & { type: 'tool' }) | null = null;
  for (let k = node.steps.length - 1; k >= 0 && !last; k--) {
    const s = node.steps[k];
    if (s.type !== 'tool') break;
    if (s.result === null) last = s;
  }
  if (last) {
    const i = last.input && typeof last.input === 'object' ? (last.input as Record<string, unknown>) : {};
    const said = typeof i.description === 'string' ? firstLine(i.description) : '';
    return {
      name: stepLabel(last.name),
      gist: said || stepSummary(last.name, last.input, last.args),
      since: last.at > EPOCH_MS ? last.at : null,
    };
  }
  // between steps: the model is composing; count from the last record
  return { name: 'thinking', gist: '', since: node.endAt > EPOCH_MS ? node.endAt : null };
}

export function fmtDur(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m ${String(sec % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function fmtTok(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  return `${Math.round(n / 1000)}k`;
}

export const HERDING = [
  'herding',
  'mustering',
  'rounding up',
  'counting sheep',
  'nudging strays',
  'whistling the dog',
  'minding the flock',
  'opening the gate',
];

export const MINE_STATUS: Record<string, string> = {
  sending: '· sending',
  sent: '✓ sent',
  confirmed: '✓',
  stopping: '⏹ interrupting…',
  stopped: '⏹ interrupted',
};

export const AUX_LABEL: Record<string, string> = {
  tool_result: '📤 result',
  note: 'ℹ️ note',
  salvage: '⏹ salvaged from screen',
};

/**
 * The whole turn — your prompt plus every reply up to the next prompt — as
 * one paste-able block, keyed by every node that belongs to it (the prompt,
 * each assistant bubble, the stats footer) so a long-press or the footer's
 * copy can find it. Tool activity is left out: it's the conversation you
 * want to carry somewhere else, not the plumbing.
 */
export function turnTexts(nodes: Node[]): Map<string, string> {
  const out = new Map<string, string>();
  let keys: string[] = [];
  let prompt: string | null = null;
  let replies: string[] = [];
  const flush = () => {
    if (!keys.length) return;
    const parts = [prompt !== null ? `**You:** ${prompt.trim()}` : null, ...replies.map((r) => r.trim())]
      .filter((p): p is string => !!p);
    const text = parts.join('\n\n');
    for (const k of keys) out.set(k, text);
    keys = [];
    prompt = null;
    replies = [];
  };
  for (const n of nodes) {
    if (n.type === 'item') {
      const it = n.item;
      const isPrompt = it.type === 'mine' || it.ev.kind === 'user';
      if (isPrompt) {
        flush();
        prompt = it.type === 'mine' ? it.mine.text : it.ev.text;
        keys.push(n.key);
      } else if (it.ev.kind === 'assistant') {
        replies.push(it.ev.text);
        keys.push(n.key);
      }
    } else if (n.type === 'asked') {
      // a question and its answer are conversation, unlike the tool calls
      if (n.state !== 'pending') replies.push(askedText(n));
    } else if (n.type === 'meta') {
      keys.push(n.key);
      flush();
    }
  }
  flush();
  return out;
}

/** an asked node as plain text: "Q → A" per question */
export function askedText(n: Asked): string {
  if (n.state === 'declined') {
    return n.qa.map((x) => `${x.q} → (declined)`).join('\n') + (n.note ? `\n${n.note}` : '');
  }
  return n.qa.map((x) => `${x.q} → ${x.a ?? '…'}`).join('\n');
}
