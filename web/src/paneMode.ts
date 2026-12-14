/* How a pane is shown: as its terminal (TUI) or as a chat (HTML).

   A pane with no agent in it is a terminal; there is nothing else to show.
   A pane with an agent is a chat by default. The rule that makes "split, type
   `claude`, keep going" work: a pane this browser has seen as a plain terminal
   stays a terminal while the agent is coming up (its trust and login prompts
   are TUI things), and turns into the chat by itself once the agent is up and
   waiting. An agent kind the server has no adapter for never has a chat: it
   stays a terminal. The header switch overrides either way, per pane, until
   the agent in it ends. */
import { useSyncExternalStore } from 'react';
import type { Agent } from '@herdr/shared';

export type PaneMode = 'tui' | 'html';

const KEY = 'herdr.paneMode';
const picks = new Map<string, PaneMode>(); // what the switch was set to
const fromShell = new Set<string>(); // seen as a plain terminal; its agent is not up yet
const kinds = new Map<string, 'shell' | 'agent'>(); // last known, for a roster blip
const subs = new Set<() => void>();
let version = 0;

try {
  const j = JSON.parse(sessionStorage.getItem(KEY) ?? '{}');
  for (const [k, v] of Object.entries(j)) if (v === 'tui' || v === 'html') picks.set(k, v);
} catch {}

function changed() {
  version += 1;
  try {
    sessionStorage.setItem(KEY, JSON.stringify(Object.fromEntries(picks)));
  } catch {}
  for (const f of subs) f();
}

/** the header switch */
export function pickPaneMode(paneId: string, mode: PaneMode) {
  if (picks.get(paneId) === mode) return;
  picks.set(paneId, mode);
  changed();
}

/** a pane the browser just split off: a terminal, before the roster says so */
export function expectShell(paneId: string) {
  kinds.set(paneId, 'shell');
  fromShell.add(paneId);
  changed();
}

/** herdr reuses pane ids: a closed pane must not hand its pick to the next */
export function forgetPane(paneId: string) {
  const had = picks.has(paneId) || fromShell.has(paneId) || kinds.has(paneId);
  picks.delete(paneId);
  fromShell.delete(paneId);
  kinds.delete(paneId);
  if (had) changed();
}

/**
 * Which face the pane shows now. `pane` is its roster entry (undefined while
 * herdr blips or the roster has not caught up with a split). Not pure: it
 * records what it sees, which is how a terminal remembers it was one.
 */
export function paneModeOf(paneId: string, pane: Agent | undefined): { mode: PaneMode; agent: boolean; auto: boolean } {
  if (!pane) {
    const shell = kinds.get(paneId) === 'shell';
    return { mode: shell ? 'tui' : (picks.get(paneId) ?? 'html'), agent: !shell, auto: false };
  }
  if (pane.shell) {
    kinds.set(paneId, 'shell');
    fromShell.add(paneId);
    picks.delete(paneId); // the agent it was picked for is gone
    return { mode: 'tui', agent: false, auto: false };
  }
  kinds.set(paneId, 'agent');
  // no adapter: the terminal is all there is (and the switch is not offered)
  if (pane.chat === false) return { mode: 'tui', agent: false, auto: false };
  // up and waiting for a prompt (or already at work): past its startup screens
  const up = pane.hasTranscript || pane.status === 'idle' || pane.status === 'done' || pane.status === 'working';
  if (up) fromShell.delete(paneId);
  const pick = picks.get(paneId);
  if (pick) return { mode: pick, agent: true, auto: false };
  // still coming up in a terminal we were watching: stay on the terminal
  if (fromShell.has(paneId)) return { mode: 'tui', agent: true, auto: true };
  return { mode: 'html', agent: true, auto: false };
}

/** re-render when a pick changes */
export function usePaneModes(): number {
  return useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => version,
  );
}
