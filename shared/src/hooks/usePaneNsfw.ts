import { useCallback, useEffect, useState } from 'react';
import { setNsfw } from '../api';
import { getPlatform } from '../platform';
import type { Agent } from '../types';

/* NSFW mode for a pane: its pictures stay blurred until tapped. The flag is
 * the server's (Agent.nsfw, sticky per session), but the roster that carries
 * it goes empty when herdr blips and is not there yet on a cold open while
 * the transcript already paints. Either gap would show every picture clear,
 * so the last answer per pane is kept on the device and used until the
 * roster speaks. */
const CACHE = 'herdr.nsfw';

function cached(): string[] {
  try {
    const j = JSON.parse(getPlatform().kv.get(CACHE) ?? '[]');
    return Array.isArray(j) ? j.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** `[on, toggle]`. `toggle` flips it on the server, shows at once (hiding
 *  must not wait on a roster round trip) and reports a failure itself. */
export function usePaneNsfw(paneId: string, agent: Agent | undefined): [boolean, (on: boolean) => Promise<void>] {
  const [last, setLast] = useState(() => cached().includes(paneId));
  const [mine, setMine] = useState<boolean | null>(null);
  const live = agent?.nsfw;
  useEffect(() => {
    if (mine !== null && live === mine) setMine(null);
  }, [live, mine]);
  useEffect(() => {
    setMine(null);
    setLast(cached().includes(paneId));
  }, [paneId]);
  useEffect(() => {
    // an agent from a server that predates the flag says nothing: leave it
    if (!agent || live === undefined) return;
    setLast(live);
    const rest = cached().filter((p) => p !== paneId);
    try {
      getPlatform().kv.set(CACHE, JSON.stringify(live ? [...rest, paneId].slice(-200) : rest));
    } catch {
      /* no storage: the roster still answers once it arrives */
    }
  }, [agent, live, paneId]);

  const toggle = useCallback(
    async (on: boolean) => {
      setMine(on);
      try {
        const r = await setNsfw(paneId, on);
        if (!r.ok) throw new Error(`blur pictures: ${r.status}`);
      } catch (e) {
        setMine(null);
        getPlatform().notifyError(String((e as Error)?.message ?? e));
      }
    },
    [paneId],
  );
  return [mine ?? live ?? last, toggle];
}
