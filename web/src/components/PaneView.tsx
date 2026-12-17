/* One pane on screen, as whichever face it has now (paneMode.ts): its chat
   (AgentView, "HTML") or its terminal (TermView, "TUI"). A plain terminal has
   only the one face. The header tools are the same on both: the switch, the
   two splits, and for a plain terminal its close. */
import { lazy, Suspense, useState, type ReactNode } from 'react';
import { chipName, closePane, describeError, errorOf, hostOf, joinHost, splitPane, type Agent, type Roster } from '@herdr/shared';
import { expectShell, forgetPane, paneModeOf, pickPaneMode, usePaneModes, type PaneMode } from '../paneMode';
import type { SignalSnapshot } from '../types';
import { shortPath } from '../util';
import { AgentView } from './AgentView';

// xterm.js is as big as the rest of the app: fetched the first time a terminal is shown
const TermScreen = lazy(() => import('./TermScreen').then((m) => ({ default: m.TermScreen })));

const SplitIcon = ({ down }: { down?: boolean }) => (
  <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3">
    <rect x="1.5" y="2.5" width="13" height="11" />
    {down ? <path d="M1.5 8h13" /> : <path d="M8 2.5v11" />}
  </svg>
);

export function PaneView({
  paneId,
  pane,
  active,
  file,
  solo,
  dock,
  signals,
  roster,
  act,
  onBack,
  onOpened,
  onGone,
}: {
  paneId: string;
  /** roster entry: an agent, or a plain terminal in an agent's clothes (`shell`) */
  pane: Agent | undefined;
  /** the route's pane */
  active: boolean;
  file: string | null;
  solo: boolean;
  /** wide enough to dock a file viewer beside the chat */
  dock: boolean;
  signals?: SignalSnapshot;
  roster: Roster;
  act?: (key: string, action: string) => Promise<unknown>;
  onBack: () => void;
  /** a pane this one split off: go to it once the roster has it */
  onOpened: (paneId: string) => void;
  /** this pane ended (its program exited, or it was closed here) */
  onGone: (paneId: string) => void;
}) {
  usePaneModes();
  const { mode, agent, auto } = paneModeOf(paneId, pane);
  const [busy, setBusy] = useState(false);
  // a pane with no agent in it at all (an agent the web cannot chat with still closes as an agent)
  const plain = !agent && !(pane && !pane.shell);

  const split = async (direction: 'right' | 'down') => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await splitPane(paneId, direction);
      if (!r.ok) throw new Error(await errorOf(r));
      const made = joinHost(String((await r.json()).paneId), hostOf(paneId));
      expectShell(made);
      onOpened(made);
    } catch (e) {
      alert(`herdr said no: ${describeError(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const close = async () => {
    if (!confirm('Close this terminal?\n\nWhatever is running in it ends.')) return;
    try {
      const r = await closePane(paneId);
      if (!r.ok) throw new Error(await errorOf(r));
      forgetPane(paneId);
      onGone(paneId);
    } catch (e) {
      alert(`herdr said no: ${describeError(e)}`);
    }
  };

  const seg = (m: PaneMode, label: string, title: string) => (
    <button
      className={m === mode ? 'on' : ''}
      aria-pressed={m === mode}
      title={title}
      onClick={() => pickPaneMode(paneId, m)}
    >
      {label}
    </button>
  );
  const tools: ReactNode = (
    <div className="pane-tools">
      {agent && (
        <div className="view-seg" role="group" aria-label="how this pane is shown">
          {seg('html', 'HTML', 'the chat: transcript, cards, composer')}
          {seg('tui', 'TUI', auto ? 'the terminal · turns into the chat by itself once the agent is ready' : 'the terminal, as herdr shows it')}
        </div>
      )}
      <button className="ghost pane-tool" disabled={busy} title="split: a terminal beside this pane" aria-label="split right" onClick={() => void split('right')}>
        <SplitIcon />
      </button>
      <button className="ghost pane-tool" disabled={busy} title="split: a terminal under this pane" aria-label="split down" onClick={() => void split('down')}>
        <SplitIcon down />
      </button>
      {plain && (
        <button className="ghost pane-tool" title="close this terminal" aria-label="close terminal" onClick={() => void close()}>
          ×
        </button>
      )}
    </div>
  );

  if (mode === 'html') {
    return <AgentView paneId={paneId} agent={pane} file={file} solo={solo} dock={dock} signals={signals} roster={roster} act={act} onBack={onBack} tools={tools} />;
  }
  const name = pane ? chipName(pane) : 'terminal';
  return (
    <div className="view-split">
      <div className="view term-view">
        <header className="bar">
          <button className="ghost back" aria-label="back" onClick={onBack}>
            ←
          </button>
          <div className="who">
            <div className="agent-name" title={pane?.cwd ?? undefined}>
              {name}
            </div>
          </div>
          {pane?.cwd && <span className="term-cwd" title={pane.cwd}>{shortPath(pane.cwd)}</span>}
          {tools}
        </header>
        <Suspense fallback={<div className="term-screen" data-phase="loading" />}>
          <TermScreen paneId={paneId} active={active} onGone={plain ? onGone : undefined} />
        </Suspense>
      </div>
    </div>
  );
}
