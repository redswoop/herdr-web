import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  AUX_LABEL,
  apiUrl,
  EPOCH_MS,
  HERDING,
  MINE_STATUS,
  baseName,
  buildNodes,
  clip,
  firstLine,
  fmtDur,
  fmtTok,
  isImagePath,
  liveStep,
  picId,
  stepFile,
  stepLabel,
  stepSummary,
  type Asked,
  type Node,
  type Step,
} from '@herdr/shared';
import { esc, md } from '../md';
import type { Item, Mine, TEvent } from '../types';
import { copyText } from '../util';

// The transcript view-model (buildNodes, step summaries, labels) lives in
// @herdr/shared — mobile renders the exact same nodes. Add tool knowledge
// there, not here.

function selectionOutside(el: Element): boolean {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.toString()) return false;
  const a = sel.anchorNode;
  const f = sel.focusNode;
  if (!a || !f) return false;
  return !el.contains(a) || !el.contains(f);
}

function flashCopied(el: HTMLElement) {
  el.classList.add('copied');
  window.setTimeout(() => el.classList.remove('copied'), 700);
}

export function Transcript({
  items,
  error,
  loaded,
  working,
  cancellableKey,
  onInterrupt,
  onOpenFile,
  pic = null,
  onAway,
  host = null,
  scrollEndRef,
  scrollOnSend = true,
}: {
  items: Item[];
  error: string | null;
  loaded: boolean;
  working: boolean;
  cancellableKey: number | null; // mine bubble that gets tap-to-stop
  onInterrupt: () => void;
  /** `pic`: the thumbnail that was clicked (its picStream id), so the viewer
   *  can page through the chat's pictures from there */
  onOpenFile: (path: string, pic?: string) => void;
  /** the picture the viewer is showing: kept in view and marked, so paging
   *  the viewer walks the transcript along with it */
  pic?: string | null;
  /** follow state for a host that shows it elsewhere (Capra's status line) */
  onAway?: (away: boolean, unseen: boolean) => void;
  /** the server thumbnails come from (multi-host); null = primary */
  host?: string | null;
  /** the host drops a "scroll to the end" function here (composer send) */
  scrollEndRef?: MutableRefObject<(() => void) | null>;
  /** a prompt you submit always scrolls into view (off: stay put, light the pill) */
  scrollOnSend?: boolean;
}) {
  const ref = useRef<HTMLElement>(null);
  const follow = useRef(true);
  // mirrors follow.current for render, plus "stuff landed while you were up there"
  const [away, setAway] = useState(false);
  const [unseen, setUnseen] = useState(false);

  // md() emits href-less <a data-file> for path-looking text — one delegated
  // handler beats wiring callbacks through dangerouslySetInnerHTML.
  // Same pass: tap a code/strong/pre chip to copy it (passwords, tokens, fences).
  const onClick = (e: React.MouseEvent) => {
    const t = e.target as HTMLElement;
    const a = t.closest('a[data-file]') as HTMLElement | null;
    const chip = t.closest('.msg code, .msg strong, .msg pre') as HTMLElement | null;

    if (a?.dataset.file) {
      // drag-select ending on a path must copy, not open the file viewer
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      onOpenFile(a.dataset.file);
      return;
    }
    // a URL chip (`http://…`) or a link inside a fence: let the browser follow it
    if (t.closest('a[href]')) return;
    if (!chip || !ref.current?.contains(chip)) return;
    if (selectionOutside(chip)) return;
    // fenced block: the inner <code> is not the chip — copy the whole pre
    const el =
      chip.tagName === 'CODE' && chip.parentElement?.tagName === 'PRE' ? chip.parentElement : chip;
    const text = (el.innerText ?? '').replace(/\n$/, '');
    if (!text) return;
    e.preventDefault();
    window.getSelection()?.removeAllRanges();
    void copyText(text).then((ok) => {
      if (ok) flashCopied(el);
    });
  };

  // your own send always lands in view, however far up you were reading
  // (the native transcript's rule); someone else's new content only lights
  // the pill
  const lastMine = useRef(-1);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const last = items[items.length - 1];
    if (last?.type === 'mine' && last.mine.key !== lastMine.current) {
      lastMine.current = last.mine.key;
      if (scrollOnSend) {
        follow.current = true;
        setAway(false);
        setUnseen(false);
        onAway?.(false, false);
      }
    }
    if (follow.current) el.scrollTop = el.scrollHeight;
    else {
      setUnseen(true);
      onAway?.(true, true);
    }
  }, [items, working]);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    setAway(!follow.current);
    if (follow.current) setUnseen(false);
    onAway?.(!follow.current, follow.current ? false : unseen);
  };

  // the WebView's viewport shrinks under the keyboard: a pinned tail stays pinned
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // a thumbnail decodes after the layout pass pinned the bottom — its height
  // would shove the tail out of view, so re-pin if we were following
  const onGrow = useCallback(() => {
    const el = ref.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, []);

  // the viewer stepped to another picture: bring its thumbnail (and what was
  // said around it) into view. One already on screen stays where it is — the
  // click that opened it must not yank the page from under the pointer.
  useEffect(() => {
    const el = ref.current;
    if (!el || !pic) return;
    const t = el.querySelector<HTMLElement>(`[data-pic="${CSS.escape(pic)}"]`);
    if (!t) return;
    const box = el.getBoundingClientRect();
    const r = t.getBoundingClientRect();
    if (r.top >= box.top && r.bottom <= box.bottom) return;
    t.scrollIntoView({ block: 'center' });
  }, [pic]);

  const toBottom = () => {
    const el = ref.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };
  if (scrollEndRef) scrollEndRef.current = toBottom;

  // the SSE tick and the working pill's 3s cycle re-render this constantly —
  // don't re-derive the node list (and re-parse markdown) unless items moved
  const nodes = useMemo(() => buildNodes(items, working), [items, working]);

  if (items.length === 0) {
    return (
      <main className="scroll transcript" ref={ref}>
        {working ? (
          <WorkingPill />
        ) : (
          (error || loaded) && <div className="empty">{error ?? 'fresh session — say something'}</div>
        )}
      </main>
    );
  }

  // a live activity group carries its own spinner; anything else at the tail
  // (fresh prompt, assistant text mid-turn) gets the standalone working pill
  const showPill = working && nodes[nodes.length - 1]?.type !== 'group';
  return (
    <main className="scroll transcript" ref={ref} onScroll={onScroll} onClick={onClick}>
      {nodes.map((n, i) => {
        if (n.type === 'group') {
          return (
            <ActivityGroup
              key={n.key}
              node={n}
              live={working && i === nodes.length - 1}
              onOpenFile={onOpenFile}
            />
          );
        }
        if (n.type === 'meta') {
          return <TurnMeta key={n.key} dur={n.dur} tok={n.tok} ctx={n.ctx} />;
        }
        if (n.type === 'command') {
          return <CommandPill key={n.key} name={n.name} args={n.args} out={n.out} err={n.err} />;
        }
        if (n.type === 'asked') return <AskedRow key={n.key} node={n} />;
        if (n.type === 'files') {
          return (
            <SentFiles
              key={n.key}
              nodeKey={n.key}
              cur={pic?.startsWith(`${n.key}:`) ? pic : null}
              files={n.files}
              caption={n.caption}
              attach={n.attach}
              host={host}
              onOpenFile={onOpenFile}
              onGrow={onGrow}
            />
          );
        }
        const it = n.item;
        return it.type === 'mine' ? (
          <MineBubble
            key={n.key}
            mine={it.mine}
            cancellable={it.mine.key === cancellableKey}
            onInterrupt={onInterrupt}
          />
        ) : (
          <EventNode key={n.key} ev={it.ev} />
        );
      })}
      {showPill && <WorkingPill />}
      {away && (
        <div className="to-bottom-anchor">
          <button
            className={`to-bottom ${unseen ? 'unseen' : ''}`}
            aria-label="scroll to bottom"
            onClick={(e) => {
              e.stopPropagation();
              toBottom();
            }}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 5v14M5 12l7 7 7-7" />
            </svg>
          </button>
        </div>
      )}
    </main>
  );
}

/* ---------- working pill ---------- */

/** Instant feedback on submit: fills the spot where the live activity group
 *  will appear once the first session-file records land, so the handoff reads
 *  as the same pill picking up real progress. */
function WorkingPill() {
  const [i, setI] = useState(() => Math.floor(Math.random() * HERDING.length));
  useEffect(() => {
    const t = setInterval(() => setI((n) => (n + 1) % HERDING.length), 3000);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="activity working-pill">
      <div className="act-head">
        <span className="live-dot" />
        <span className="act-count" key={i}>
          {HERDING[i]}
        </span>
        <span className="ell">
          <i />
          <i />
          <i />
        </span>
      </div>
    </div>
  );
}

const EventNode = memo(function EventNode({ ev }: { ev: TEvent }) {
  if (ev.kind === 'interrupted') {
    return <div className="interrupt-divider">⏹ interrupted</div>;
  }
  if (ev.kind === 'note' && ev.name === 'compact') {
    return <div className="interrupt-divider">⟲ context compacted</div>;
  }
  // pi: a turn that died (model error, abort) is the reply — show it, don't
  // fold it under a generic note
  if (ev.kind === 'note' && ev.name === 'aborted') {
    return <div className="interrupt-divider">⏹ turn interrupted</div>;
  }
  if (ev.kind === 'note' && ev.name === 'error') {
    return <div className="note-error">⚠ {ev.text}</div>;
  }
  // a background task reporting in (it is what woke the agent for this turn)
  if (ev.kind === 'note' && ev.name === 'task') {
    return <div className="interrupt-divider">⚙ {ev.text}</div>;
  }
  if (ev.kind === 'user') {
    return <div className="msg user" dangerouslySetInnerHTML={{ __html: md(ev.text) }} />;
  }
  if (ev.kind === 'assistant') {
    return <div className={`msg assistant${ev.summary ? ' summary' : ''}`} dangerouslySetInnerHTML={{ __html: md(ev.text) }} />;
  }
  return (
    <details className="aux">
      <summary>{AUX_LABEL[ev.kind] ?? ev.kind}</summary>
      <div className="body">
        <pre dangerouslySetInnerHTML={{ __html: esc(clip(ev.text)) }} />
      </div>
    </details>
  );
});

/* ---------- a question the agent asked, and the answer ---------- */

const AskedRow = memo(function AskedRow({ node }: { node: Asked }) {
  return (
    <div className={`asked ${node.state}`}>
      {node.qa.map((x, i) => (
        <div className="asked-qa" key={i}>
          <div className="asked-q">{x.q}</div>
          {node.state === 'answered' && <div className="asked-a">→ {x.a ?? '(no answer)'}</div>}
        </div>
      ))}
      {node.state !== 'answered' && (
        <div className="asked-status">{node.state === 'declined' ? '✕ declined' : '… waiting for an answer'}</div>
      )}
      {node.note && <div className="asked-a asked-note">{node.note}</div>}
    </div>
  );
});

/* ---------- activity group ---------- */

/** Wall clock at 1s while `on`; a finished group never ticks. */
function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

const ActivityGroup = memo(function ActivityGroup({
  node,
  live,
  onOpenFile,
}: {
  node: Node & { type: 'group' };
  live: boolean;
  onOpenFile: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const tools = node.steps.filter((s) => s.type === 'tool');
  const thoughts = node.steps.length - tools.length;

  // "Bash ×3 · Read ×2 · Grep" — top three tools by use count
  const tally = new Map<string, number>();
  for (const t of tools) tally.set(t.name, (tally.get(t.name) ?? 0) + 1);
  const names = [...tally.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([n, c]) => (c > 1 ? `${n} ×${c}` : n))
    .join(' · ');

  // live: the step in flight and a clock counting up from when it began
  const running = live ? liveStep(node) : null;
  const now = useNow(running?.since != null);
  const ran = running?.since != null ? Math.max(0, now - running.since) : null;

  const dur =
    node.startAt > EPOCH_MS && node.endAt > node.startAt ? node.endAt - node.startAt : null;

  const count = tools.length
    ? `${tools.length} tool${tools.length === 1 ? '' : 's'}`
    : `thought${thoughts === 1 ? '' : ` ×${thoughts}`}`;

  return (
    <div className={`activity ${open ? 'open' : ''}`}>
      <button className="act-head" onClick={() => setOpen((o) => !o)}>
        <span className="chev">▸</span>
        {running ? (
          <>
            <span className="live-dot" />
            <span className="act-count">{running.name}…</span>
            {(running.gist || names) && <span className="act-names">{running.gist || names}</span>}
            {ran !== null && ran >= 1000 && <span className="act-dur">{fmtDur(ran)}</span>}
          </>
        ) : (
          <>
            <span className="act-count">{count}</span>
            {names && <span className="act-names">{names}</span>}
            {dur !== null && dur >= 1000 && <span className="act-dur">{fmtDur(dur)}</span>}
          </>
        )}
      </button>
      {open && (
        <div className="act-steps">
          {node.steps.map((s) => (
            <StepRow key={s.key} step={s} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
    </div>
  );
});

function StepRow({ step, onOpenFile }: { step: Step; onOpenFile: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  if (step.type === 'thought') {
    return (
      <div className="step">
        <button className="step-head" onClick={() => setOpen((o) => !o)}>
          <span className="step-name thought">💭</span>
          <span className="step-sum">{firstLine(step.text)}</span>
        </button>
        {open && (
          <div className="step-detail">
            <pre dangerouslySetInnerHTML={{ __html: esc(clip(step.text)) }} />
          </div>
        )}
      </div>
    );
  }
  if (step.type === 'result') {
    return (
      <div className="step">
        <button className="step-head" onClick={() => setOpen((o) => !o)}>
          <span className="step-name">result</span>
          <span className="step-sum">{firstLine(step.text)}</span>
        </button>
        {open && (
          <div className="step-detail">
            <pre dangerouslySetInnerHTML={{ __html: esc(clip(step.text)) }} />
          </div>
        )}
      </div>
    );
  }
  const file = stepFile(step.name, step.input);
  return (
    <div className="step">
      <button className="step-head" onClick={() => setOpen((o) => !o)}>
        <span className="step-name">{stepLabel(step.name)}</span>
        {file ? (
          <span
            className="step-sum step-file"
            onClick={(e) => {
              e.stopPropagation();
              onOpenFile(file);
            }}
          >
            {stepSummary(step.name, step.input, step.args)}
          </span>
        ) : (
          <span className="step-sum">{stepSummary(step.name, step.input, step.args)}</span>
        )}
        {step.result === null && <span className="step-pending">…</span>}
      </button>
      {open && (
        <div className="step-detail">
          {step.args && <pre dangerouslySetInnerHTML={{ __html: esc(clip(step.args)) }} />}
          {step.result !== null && (
            <>
              <div className="step-detail-label">result</div>
              <pre dangerouslySetInnerHTML={{ __html: esc(clip(step.result)) }} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** A slash command run in the TUI (`/model`, `/compact`, …) or a `!` bash
 *  line; stdout expands on tap (bash output starts open), errors render
 *  expanded — yellow bold, like claude itself. */
const CommandPill = memo(function CommandPill({
  name,
  args,
  out,
  err,
}: {
  name: string;
  args: string;
  out: string;
  err: string;
}) {
  // `!` bash mode: the output is what you asked for — show it
  const [open, setOpen] = useState(name === '!');
  const label = [name || 'command output', args].filter(Boolean).join(' ');
  return (
    <div className={`command-pill ${open ? 'open' : ''} ${name === '!' ? 'bash' : ''}`}>
      <button
        className="cmd-head"
        onClick={out ? () => setOpen((o) => !o) : undefined}
        disabled={!out}
      >
        <span className="cmd-glyph">⌘</span>
        <span className="cmd-name">{label}</span>
        {out && <span className="chev">▸</span>}
      </button>
      {open && <pre className="cmd-out" dangerouslySetInnerHTML={{ __html: esc(clip(out)) }} />}
      {err && <pre className="cmd-err" dangerouslySetInnerHTML={{ __html: esc(clip(err)) }} />}
    </div>
  );
});

/* ---------- sent files ---------- */

const rawUrl = (path: string, host: string | null) =>
  apiUrl(`/api/file/raw?path=${encodeURIComponent(path)}`, host);

/** SendUserFile: thumbnails for images, chips for the rest; tap opens the
 *  file viewer. Most of these live in a /tmp scratchpad that a reboot wipes,
 *  so a dead thumbnail folds to a "gone" chip instead of a broken image. */
const SentFiles = memo(function SentFiles({
  nodeKey,
  cur,
  files,
  caption,
  attach,
  host,
  onOpenFile,
  onGrow,
}: {
  nodeKey: string;
  /** the picture of this card the viewer has open (picStream id), if any */
  cur: string | null;
  files: string[];
  caption: string;
  attach: boolean;
  host: string | null;
  onOpenFile: (path: string, pic?: string) => void;
  onGrow: () => void;
}) {
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  // a picture keeps its slot in `files` as its id (shared picStream agrees)
  const imgs = attach
    ? []
    : files.map((f, slot) => ({ f, id: picId(nodeKey, slot) })).filter(({ f }) => isImagePath(f) && !gone.has(f));
  const chips = files.filter((f) => !imgs.some((i) => i.f === f));
  return (
    <div className="sent-files">
      {caption && <div className="sent-caption">{caption}</div>}
      {imgs.length > 0 && (
        <div className={`sent-thumbs ${imgs.length === 1 ? 'solo' : ''}`}>
          {imgs.map(({ f, id }) => (
            <button
              key={id}
              className={`sent-thumb ${id === cur ? 'cur' : ''}`}
              data-pic={id}
              title={f}
              onClick={() => onOpenFile(f, id)}
            >
              <img
                src={rawUrl(f, host)}
                alt={baseName(f)}
                loading="lazy"
                onLoad={onGrow}
                onError={() => setGone((g) => new Set(g).add(f))}
              />
            </button>
          ))}
        </div>
      )}
      {chips.length > 0 && (
        <div className="sent-chips">
          {chips.map((f) =>
            gone.has(f) ? (
              <span key={f} className="sent-chip gone" title={f}>
                {baseName(f)} · gone
              </span>
            ) : (
              <button key={f} className="sent-chip" title={f} onClick={() => onOpenFile(f)}>
                📎 {baseName(f)}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  );
});

const TurnMeta = memo(function TurnMeta({
  dur,
  tok,
  ctx,
}: {
  dur: number | null;
  tok: number;
  ctx: number | null;
}) {
  const parts = [
    dur !== null ? fmtDur(dur) : null,
    tok > 0 ? `${fmtTok(tok)} tokens` : null,
    ctx !== null && ctx > 0 ? `ctx ${fmtTok(ctx)}` : null,
  ].filter(Boolean);
  if (!parts.length) return null;
  return <div className="turn-meta">{parts.join(' · ')}</div>;
});

/* ---------- prompt bubble ---------- */

const MineBubble = memo(function MineBubble({
  mine,
  cancellable,
  onInterrupt,
}: {
  mine: Mine;
  cancellable: boolean;
  onInterrupt: () => void;
}) {
  // interrupt lives on the status line ONLY: a click anywhere else in the
  // bubble is text selection, not intent (same fix as mobile, 71567d8)
  return (
    <div className={`msg user ${cancellable ? 'cancellable' : ''}`}>
      <span dangerouslySetInnerHTML={{ __html: md(mine.text) }} />
      <div className="sent-status" onClick={cancellable ? onInterrupt : undefined}>
        {MINE_STATUS[mine.state]}
      </div>
    </div>
  );
});
