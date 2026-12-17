import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Guard } from './Guard';
import {
  MODE_DESC,
  MODE_LABEL,
  MODE_ORDER,
  buildNodes,
  chipName,
  ctxHeat,
  fmtTokens,
  isTuiChrome,
  picStream,
  shortModel,
  sessionReadout,
  useAgentMode,
  useKindCommands,
} from '@herdr/shared';
import { agentPath, errorOf, post } from '../api';
import { usePaneNsfw } from '@herdr/shared/hooks/usePaneNsfw';
import { reveil } from '../veil';
import { useAgentSession } from '../hooks/useAgentSession';
import { useBlockedContext } from '../hooks/useBlockedContext';
import { WIDE, useMediaQuery } from '../hooks/useMediaQuery';
import type { Agent, AnswerBody, RestoredDraft, RewindState, SessionEntry } from '../types';
import { BlockedCard } from './BlockedCard';
import { ResumeCard } from './ResumeCard';
import { SessionChip, StatusLine } from './StatusLine';
import { attentionRows } from '@herdr/shared';
import { AttentionRow } from './AttentionRow';
import { ArcRail, trackFor } from './ArcRail';
import type { Roster, SignalSnapshot } from '../types';
import { RewindCard } from './RewindCard';
import { Composer } from './Composer';
import { FileViewer } from './FileViewer';
import { LiveTail } from './LiveTail';
import { ScreenMirror } from './ScreenMirror';
import { Transcript } from './Transcript';
import { Pop } from './ui/Pop';
import { Split, SplitHandle, SplitPane } from './ui/Split';
import { renameAgentTo } from '../manage';
import { focusHomeSoon } from '../focus';

export function AgentView({
  paneId,
  agent,
  file,
  onBack,
  signals,
  roster,
  act,
  solo = true,
  dock = true,
  tools,
}: {
  /** the route's pane id — the stable identity. `agent` is roster metadata
   *  that momentarily vanishes when herdr blips (herdrDown returns an empty
   *  roster); driving paneId off it would tear down the session hooks and
   *  wipe composer drafts on every daemon restart. */
  paneId: string;
  agent: Agent | undefined;
  file: string | null;
  /** the signal store: this chat shows the rows for things it launched */
  signals?: SignalSnapshot;
  roster?: Roster;
  act?: (key: string, action: string) => Promise<unknown>;
  onBack: () => void;
  /** false = one of several chats side by side (Columns): no tracker rail */
  solo?: boolean;
  /** false = no room beside the chat for an open file: the viewer covers the page */
  dock?: boolean;
  /** pane-level controls for the end of the header (PaneView: HTML/TUI, splits) */
  tools?: ReactNode;
}) {
  const status = agent?.status;
  const { items, error, loaded, send, interrupt, cooldown, working, restoredDraft, inject } =
    useAgentSession(paneId, status, agent?.agent);
  const { ctx, refresh } = useBlockedContext(paneId, status);
  const {
    mode,
    busy: modeBusy,
    setMode,
    accept: acceptMode,
  } = useAgentMode(paneId, agent?.agent, status);
  const [modeOpen, setModeOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsRef = useRef<HTMLButtonElement>(null);
  const closeDetails = useCallback(() => setDetailsOpen(false), []);
  const modeChipRef = useRef<HTMLButtonElement>(null);
  const closeMode = useCallback(() => setModeOpen(false), []);
  // header name → inline rename; Esc flags a cancel before the blur commits
  const [naming, setNaming] = useState(false);
  const nameCancel = useRef(false);
  const commands = useKindCommands(agent?.agent, agent?.host);
  // NSFW mode: pictures blurred until tapped (veil.ts)
  const [veil, setVeil] = usePaneNsfw(paneId, agent);
  const toggleVeil = useCallback(
    (on: boolean) => {
      if (on) reveil(); // turning it on hides what was lifted, too
      void setVeil(on);
    },
    [setVeil],
  );
  // model · effort · context, off the newest assistant record
  const readout = useMemo(() => sessionReadout(items), [items]);
  // live TUI mirror opened by hand: the blocked banner's "view screen", or
  // the blocked card's multi-select `done`
  const [mirror, setMirror] = useState(false);
  // /rewind panel state, screen-parsed server-side; null = card closed
  const [rewind, setRewind] = useState<RewindState | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  // a conversation-restore hands back the rewound message as a composer draft
  const [rewindDraft, setRewindDraft] = useState<RestoredDraft | null>(null);
  const rewindNonce = useRef(0);
  // /resume typed in the composer — local override, opens the session card
  const [resumeOpen, setResumeOpen] = useState(false);
  const [keysPinned, setKeysPinned] = useState(false);
  const [keysForced, setKeysForced] = useState(false); // 409 fallback

  const fileHash = useCallback(
    (p: string) => `#/agent/${encodeURIComponent(paneId)}/file/${encodeURIComponent(p)}`,
    [paneId],
  );
  // every picture the transcript drew, and the one the viewer was opened on:
  // from a thumbnail, ‹ › walk the chat's pictures instead of the file's folder
  const pics = useMemo(() => picStream(buildNodes(items, false)), [items]);
  const [pic, setPic] = useState<string | null>(null);
  const openFile = useCallback(
    (p: string, at?: string) => {
      setPic(at ?? null);
      location.hash = fileHash(p);
    },
    [fileHash],
  );
  // a path typed, picked from a folder or the recents: not a chat picture
  const navFile = useCallback((p: string) => openFile(p), [openFile]);
  // paging sideways through pictures: one history entry, not forty
  const stepFile = useCallback(
    (p: string, at: string | null) => {
      setPic(at);
      location.replace(fileHash(p));
    },
    [fileHash],
  );

  // per-pane stack of viewed files (resolved paths), newest first, persisted
  // so it survives reloads; x-ing an entry only forgets it, never closes
  const histKey = `herdr.fileHist.${paneId}`;
  const [fileHist, setFileHist] = useState<string[]>(() => {
    try {
      const j = JSON.parse(localStorage.getItem(histKey) ?? '[]');
      return Array.isArray(j) ? j.filter((x) => typeof x === 'string').slice(0, 30) : [];
    } catch {
      return [];
    }
  });
  const mutateHist = useCallback(
    (fn: (h: string[]) => string[]) => {
      setFileHist((h) => {
        const next = fn(h);
        try {
          localStorage.setItem(histKey, JSON.stringify(next));
        } catch {}
        return next;
      });
    },
    [histKey],
  );
  const onFileLoaded = useCallback(
    (p: string) => mutateHist((h) => [p, ...h.filter((x) => x !== p)].slice(0, 30)),
    [mutateHist],
  );
  const forgetFile = useCallback(
    (p: string) => mutateHist((h) => h.filter((x) => x !== p)),
    [mutateHist],
  );

  const blocked = status === 'blocked';
  useEffect(() => {
    if (!blocked) {
      setKeysForced(false);
      setMirror(false);
    }
  }, [blocked]);

  // panel/card state is per-pane
  useEffect(() => {
    setRewind(null);
    setResumeOpen(false);
    setMirror(false);
  }, [paneId]);

  // an interrupt-restored draft outranks a stale rewind draft
  useEffect(() => {
    if (restoredDraft) setRewindDraft(null);
  }, [restoredDraft]);

  const rewindOp = useCallback(
    async function op(body: { op: string; index?: number; option?: number }, retried = false): Promise<void> {
      const r = await post(agentPath(paneId, 'rewind'), body);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        // a draft is stranded on the TUI composer — offer to clear it (one
        // C-c clears a non-empty claude input line) and try again
        if (
          !retried &&
          body.op === 'open' &&
          r.status === 409 &&
          /composer/.test(j.error ?? '') &&
          confirm(`${j.error}\n\nClear the TUI input line and open rewind?`)
        ) {
          await post(agentPath(paneId, 'keys'), { keys: ['C-c'] }).catch(() => null);
          await new Promise((res) => setTimeout(res, 500));
          return op(body, true);
        }
        alert(j.error ?? r.statusText);
        setRewind(null);
        return;
      }
      if (j.step === 'list' || j.step === 'confirm') {
        setRewind(j as RewindState);
      } else {
        if (j.draft) setRewindDraft({ text: j.draft, n: rewindNonce.current++ });
        setRewind(null);
      }
    },
    [paneId],
  );

  const openRewind = useCallback(async () => {
    setRewindBusy(true);
    try {
      await rewindOp({ op: 'open' });
    } finally {
      setRewindBusy(false);
    }
  }, [rewindOp]);

  const go = useCallback((p: string) => {
    location.hash = `#/agent/${encodeURIComponent(p)}`;
  }, []);

  // /resume <id> typed with an argument: jump if that session is already live
  // in a pane, otherwise spawn a resumed pane. Prefix match spares typing a
  // full uuid; an id the list doesn't know is still tried verbatim.
  const resumeById = useCallback(
    async (id: string) => {
      const cwd = agent?.cwd ?? '';
      const kind = agent?.agent ?? 'claude';
      let title: string | null = null;
      try {
        const r = await fetch(
          `/api/sessions?cwd=${encodeURIComponent(cwd)}&kind=${encodeURIComponent(kind)}`,
        );
        const { sessions } = (await r.json()) as { sessions: SessionEntry[] };
        const hit =
          sessions.find((s) => s.sessionId === id) ??
          sessions.find((s) => s.sessionId.startsWith(id));
        if (hit?.livePaneId) return go(hit.livePaneId);
        if (hit) ({ sessionId: id, title } = hit);
      } catch {}
      const r = await post('/api/chats', {
        kind,
        cwd,
        resume: id,
        name: title ?? undefined,
        label: title ?? undefined,
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return alert(j.error ?? r.statusText);
      go(j.paneId as string);
    },
    [agent?.cwd, agent?.agent, go],
  );

  // Slash commands open local TUI dialogs (/model, /resume, …) that herdr
  // deliberately doesn't report as blocked and the session file can't see
  // until they finish. When WE sent the command, we know a dialog is (about
  // to be) up: mirror the live screen after a short delay — the delay keeps
  // instant commands from flashing it. The command's record landing in the
  // session file is the completion signal that dismisses the mirror.
  const [dialog, setDialog] = useState<{ sinceKey: number } | null>(null);
  const [poke, setPoke] = useState(0); // bumped per strip-key tap → mirror refreshes now
  const armRef = useRef<{ timer: number; sinceKey: number } | null>(null);
  // what the screen looked like before the command ran + what was typed —
  // for salvaging output of commands that never write a session-file record
  const preDialogRef = useRef<{ cmd: string; lines: Set<string> } | null>(null);
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  const closeDialog = useCallback(() => {
    if (armRef.current) {
      clearTimeout(armRef.current.timer);
      armRef.current = null;
    }
    setDialog(null);
  }, []);

  const sendFromComposer = useCallback(
    async (text: string) => {
      // Local overrides: commands with a first-class web UI never reach the
      // TUI — the generic path below would only mirror the raw dialog.
      // /rewind opens the RewindCard (claude's panel); /resume [id] resumes
      // into a NEW pane (this one can't swap sessions under itself), or jumps
      // if already live — every resumable kind (claude/grok/codex/pi).
      const ov = /^\/(rewind|resume)(?:\s+(\S+))?$/.exec(text.trim());
      if (ov?.[1] === 'rewind' && agent?.agent === 'claude') return openRewind();
      if (ov?.[1] === 'resume' && agent?.cwd && ['claude', 'grok', 'codex', 'pi'].includes(agent.agent)) {
        return ov[2] ? resumeById(ov[2]) : setResumeOpen(true);
      }
      // Session switches that leave no record anywhere: pi's /new (and /clear,
      // aliased by an extension) and codex's /new only print a toast, so a
      // bubble would wait forever for its echo and the toast would read as a
      // dialog. Fire it raw — herdr reports the new session and the stream
      // resets onto it (claude's /clear does write a record, so it isn't here).
      if (
        (agent?.agent === 'pi' && /^\/(new|clear)$/.test(text.trim()))
        || (agent?.agent === 'codex' && text.trim() === '/new')
      ) {
        const r = await post(agentPath(paneId, 'prompt'), { text: text.trim() });
        if (!r.ok) throw new Error(await errorOf(r));
        return;
      }
      const slash = text.trim().startsWith('/');
      if (slash) {
        // baseline the screen before the command runs, so dialog residue
        // (e.g. an "Unknown command" error) can be diffed out later
        try {
          const r = await fetch(agentPath(paneId, 'screen'));
          const { text: raw } = await r.json();
          preDialogRef.current = {
            cmd: text.trim(),
            lines: new Set((raw ?? '').split('\n').map((l: string) => l.trim())),
          };
        } catch {
          preDialogRef.current = { cmd: text.trim(), lines: new Set() };
        }
      }
      await send(text);
      if (!slash) return;
      let sinceKey = -1;
      for (const it of itemsRef.current) {
        if (it.type === 'event' && it.key > sinceKey) sinceKey = it.key;
      }
      closeDialog();
      const timer = window.setTimeout(() => {
        armRef.current = null;
        setDialog({ sinceKey });
      }, 800);
      armRef.current = { timer, sinceKey };
    },
    [send, closeDialog, paneId, agent?.agent, agent?.cwd, openRewind, resumeById],
  );

  // The dialog closed without ever writing a session-file record (chrome came
  // back first). Whatever it printed exists only on the TUI screen — diff
  // against the pre-command baseline and inject it as a synthetic command
  // pill so the output isn't lost (e.g. "Unknown command: /mode").
  const onDialogGone = useCallback(
    (finalScreen: string) => {
      const base = preDialogRef.current;
      preDialogRef.current = null;
      closeDialog();
      if (!base) return;
      let residue = finalScreen
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !base.lines.has(l) && !isTuiChrome(l));
      if (!residue.length) return;
      // a scrolled screen can diff in old conversation lines — keep it short
      if (residue.length > 12) residue = [...residue.slice(0, 12), '…'];
      inject([
        { kind: 'command', name: base.cmd, text: '' },
        // claude renders these as yellow bold text, not tucked-away stdout —
        // command_err renders expanded; drop the ● bullets, keep the words
        { kind: 'command_err', text: residue.map((l) => l.replace(/^●\s*/, '')).join('\n') },
      ]);
    },
    [closeDialog, inject],
  );

  // command finished (its record hit the session file) → dismiss the mirror;
  // 'user' too — custom skill commands land as a plain prompt turn
  useEffect(() => {
    const since = armRef.current?.sinceKey ?? dialog?.sinceKey;
    if (since == null) return;
    const done = items.some(
      (it) =>
        it.type === 'event' &&
        it.key > since &&
        (it.ev.kind === 'command' || it.ev.kind === 'user'),
    );
    if (done) closeDialog();
  }, [items, dialog, closeDialog]);

  useEffect(() => closeDialog, [paneId, closeDialog]);

  // the latest locally-sent bubble gets tap-to-stop while the agent works
  const cancellableKey = useMemo(() => {
    if (!working) return null;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const it = items[i];
      if (
        it.type === 'mine' &&
        (it.mine.state === 'sending' || it.mine.state === 'sent' || it.mine.state === 'confirmed')
      ) {
        return it.mine.key;
      }
    }
    return null;
  }, [items, working]);

  const onAnswer = async (body: AnswerBody) => {
    // a card names its prompt, so a stale one can't answer whatever came next
    const named = ctx && 'prompt' in ctx && ctx.prompt ? ctx.prompt : null;
    const r = await post(agentPath(paneId, 'answer'), named ? { ...body, prompt: named } : body);
    if (r.status === 409) {
      // the card was behind the screen (a second tap after the form moved
      // on): nothing was sent, so just draw the card that is up now
      if ((await r.json().catch(() => null))?.stale) {
        refresh();
        return false;
      }
      // screen no longer shows what we thought — fall back to raw controls
      setKeysForced(true);
      alert('The screen changed — showing raw keys instead.');
      return false;
    }
    if (!r.ok) {
      alert(await errorOf(r));
      return false;
    }
    setPoke((p) => p + 1); // a toggle just landed — repaint the mirror now
    setTimeout(refresh, 600); // menu may advance to the next question
    return true;
  };

  // The blocked screen is always the LIVE mirror (bottom-anchored, repaints
  // on every strip key) — a one-shot capture showed the top of the pane, so a
  // prompt drawn under the shell's launch banner was off-screen and the keys
  // looked dead. Also what `done` on a multi-select pulls up: taps toggle
  // boxes the card can't see.
  const toggleMirror = useCallback(() => setMirror((m) => !m), []);

  const showBlockedCard = blocked && !keysForced && ctx != null && ctx.kind !== 'none' && ctx.kind !== 'unknown';
  // keyboard focus follows the chat: to the card while one is up, to the
  // composer otherwise (on open, and each time a card comes or goes)
  const cardUp = showBlockedCard || resumeOpen || (rewind != null && (rewind.step === 'list' || rewind.step === 'confirm'));
  useEffect(() => { focusHomeSoon(); }, [paneId, cardUp]);
  const showKeys =
    keysPinned || dialog !== null || mirror || (blocked && (keysForced || ctx?.kind === 'unknown'));
  // grok's plan overlay is driven by a/s/q — none of which are on the default
  // pad, and Esc does not dismiss it. Keep them on the strip whenever this
  // card is up so a 409 fallback isn't another dead end.
  const extraKeys: [string, string][] =
    agent?.agent === 'grok' && ctx?.kind === 'plan' ? [['a', 'a'], ['s', 's'], ['q', 'q']] : [];
  const wide = useMediaQuery(WIDE);

  const main = (
      <div className={`view ${veil ? 'nsfw' : ''}`}>
        <header className="bar">
        <button className="ghost back" aria-label="back" onClick={onBack}>
          ←
        </button>
        <div className="who">
          {naming && agent ? (
            <input
              className="agent-name name-edit"
              aria-label="session name"
              autoFocus
              defaultValue={chipName(agent)}
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
                else if (e.key === 'Escape') {
                  e.stopPropagation();
                  nameCancel.current = true;
                  e.currentTarget.blur();
                }
              }}
              onBlur={(e) => {
                if (!nameCancel.current) void renameAgentTo(agent, e.currentTarget.value);
                nameCancel.current = false;
                setNaming(false);
              }}
            />
          ) : (
            <div
              className={`agent-name ${agent ? 'renamable' : ''}`}
              title={agent ? 'click to rename' : undefined}
              onClick={agent ? () => setNaming(true) : undefined}
            >
              {agent ? chipName(agent) : paneId}
            </div>
          )}
        {/* model · effort · ctx · cwd: on the phone the line under the name,
            as always; on wide it lives behind one chip (the glanceable two on
            it) so the bar is one row. The readouts stay the controls either way */}
        {agent && !wide && (
          <StatusLine
            agent={agent}
            readout={readout}
            commands={commands}
            disabled={status === 'working' || blocked || rewindBusy}
            onSend={(text) => sendFromComposer(text)}
            onOpenDir={openFile}
          />
        )}
        </div>
        {agent && wide && (
          <>
            <button
              ref={detailsRef}
              className={`chip details-chip ${detailsOpen ? 'on' : ''}`}
              title="session details: model · effort · context · folder"
              onClick={() => setDetailsOpen((o) => !o)}
            >
              <span className="details-model">
                {(readout.model ? shortModel(readout.model) : null) ?? agent.displayAgent ?? agent.agent}
              </span>
              {readout.ctx != null && (
                <span className={`details-ctx ${ctxHeat(readout) ?? ''}`}>{fmtTokens(readout.ctx)}</span>
              )}
              {agent.nsfw && <span className="details-veil veil-on">nsfw</span>}
            </button>
            <Pop open={detailsOpen} onClose={closeDetails} anchor={detailsRef} align="right" className="details-pop">
              <StatusLine
                agent={agent}
                readout={readout}
                commands={commands}
                disabled={status === 'working' || blocked || rewindBusy}
                onSend={(text) => sendFromComposer(text)}
                onOpenDir={(p) => {
                  closeDetails();
                  openFile(p);
                }}
              />
            </Pop>
          </>
        )}
        {agent?.agent === 'claude' && mode !== 'unknown' && (
          <button
            ref={modeChipRef}
            className={`chip mode-chip mode-${mode} ${modeBusy ? 'busy' : ''}`}
            disabled={modeBusy}
            onClick={() => setModeOpen((o) => !o)}
          >
            {MODE_LABEL[mode]}
          </button>
        )}
        <SessionChip
          status={status}
          commands={commands}
          disabled={status === 'working' || blocked || rewindBusy}
          nsfw={veil}
          onNsfw={agent ? toggleVeil : undefined}
          onSend={(text) => sendFromComposer(text)}
          onPanel={(ui) => {
            if (ui === 'rewind') void openRewind();
            else if (ui === 'resume') setResumeOpen(true);
          }}
        />
        <Pop open={modeOpen} onClose={closeMode} anchor={modeChipRef} align="right">
          {MODE_ORDER.map((m) => (
            <button
              key={m}
              className={`mode-row ${m === mode ? 'current' : ''}`}
              disabled={modeBusy}
              onClick={async () => {
                setModeOpen(false);
                if (m !== mode) await setMode(m);
              }}
            >
              <span className="mode-name">
                {m === mode ? '❯ ' : ''}
                {MODE_LABEL[m]}
              </span>
              <span className="mode-desc">{MODE_DESC[m]}</span>
            </button>
          ))}
        </Pop>
        {tools}
      </header>
      {signals && act && (() => {
        const rows = attentionRows(signals, roster ?? null, { paneId });
        return rows.length ? <div className="arows in-chat">{rows.map((r) => <AttentionRow key={r.key} row={r} act={act} compact />)}</div> : null;
      })()}

      {blocked && (
        <div className="blocked-banner">
          <span className="banner-text">agent is waiting on you</span>
          <button className="ghost" onClick={toggleMirror}>
            {mirror ? 'hide screen' : 'view screen'}
          </button>
        </div>
      )}

      <Transcript
        items={items}
        error={error}
        loaded={loaded}
        working={working}
        cancellableKey={cancellableKey}
        onInterrupt={interrupt}
        onOpenFile={openFile}
        pic={file ? pic : null}
      />

      {showBlockedCard && ctx && (
        <BlockedCard
          ctx={ctx}
          onAnswer={onAnswer}
          screenLive={mirror}
          onToggleScreen={toggleMirror}
        />
      )}

      {rewind && (rewind.step === 'list' || rewind.step === 'confirm') && (
        <RewindCard state={rewind} onOp={rewindOp} onClose={() => rewindOp({ op: 'cancel' })} />
      )}

      {resumeOpen && agent?.cwd && (
        <ResumeCard
          cwd={agent.cwd}
          kind={agent.agent}
          selfPaneId={paneId}
          onGo={(p) => {
            setResumeOpen(false);
            go(p);
          }}
          onClose={() => setResumeOpen(false)}
        />
      )}

      {/* session files only get content when a block completes — while the
          agent works, the live screen is the only real-time view */}
      {working && !dialog && !blocked && <LiveTail paneId={paneId} onMode={acceptMode} />}

      {/* a slash-command dialog outranks the hand-opened mirror — same widget,
          but that one self-dismisses and salvages the command's output. A
          confirm the server promoted to a card (/model) needs no raw mirror */}
      {((dialog && !showBlockedCard) || mirror) && (
        <ScreenMirror
          paneId={paneId}
          poke={poke}
          pinned={!dialog}
          onClose={dialog ? closeDialog : toggleMirror}
          onGone={onDialogGone}
        />
      )}

      <Composer
        paneId={paneId}
        working={working}
        cooldown={cooldown}
        restoredDraft={rewindDraft ?? restoredDraft}
        showKeys={showKeys}
        extraKeys={extraKeys}
        onSend={sendFromComposer}
        onInterrupt={interrupt}
        onToggleKeys={() => setKeysPinned((p) => !p)}
        onKeyTap={() => setPoke((p) => p + 1)}
      />
      </div>
  );

  const viewer = file && (
    <FileViewer
      path={file}
      cwd={agent?.cwd ?? null}
      docked={wide && dock}
      veil={veil}
      history={fileHist}
      stream={pics}
      pic={pic}
      onClose={() => {
        location.hash = `#/agent/${encodeURIComponent(paneId)}`;
      }}
      onNavigate={navFile}
      onStep={stepFile}
      onLoaded={onFileLoaded}
      onRemoveHist={forgetFile}
    />
  );

  // room + file open → resizable split; otherwise the viewer (if any) is a
  // fixed full-screen overlay and needs no layout slot
  if (wide && dock && viewer) {
    return (
      <Split id="file" className="view-split">
        <SplitPane id="transcript" minSize={320}>{main}</SplitPane>
        <SplitHandle />
        <SplitPane id="viewer" defaultSize="44%" minSize={300} maxSize="70%">{viewer}</SplitPane>
      </Split>
    );
  }
  const track = wide && solo ? trackFor(signals, paneId, agent?.cwd) : null;
  return (
    <div className="view-split">
      {main}
      {viewer}
      {track && !viewer && <Guard name="tracker" resetKey={track.updatedAt}><ArcRail track={track} /></Guard>}
    </div>
  );
}
