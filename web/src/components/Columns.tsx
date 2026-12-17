/* The chats on screen: one, or a herdr tab's agents laid out as herdr has
   them split, side by side and stacked, nested however the tab is.

   The route still names ONE pane, the active chat: every link, push and pill
   keeps working, and it lands with the right one lit. The others are
   derived: the active pane's tab-mates, placed by herdr's split tree
   (tabTree) when there is room. Clicking or focusing into a chat makes it
   the active one.

   Every chat is a flat child of .cols (.col, keyed by pane) and is placed by
   percentages, whatever the tree looks like. So a chat never remounts when
   its neighbours come and go or the tab is split again. While the active
   chat has a file open the neighbours are hidden, not unmounted: the viewer
   takes their room and they come back as they were. */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from 'react';
import { tabTree, treePanes, type Agent, type PaneTree, type Roster } from '@herdr/shared';
import type { SignalSnapshot } from '../types';
import { focusHome } from '../focus';
import { PaneView } from './PaneView';

/** a pane smaller than this is not worth having: show one pane instead */
export const MIN_W = 380;
export const MIN_H = 280;
/** least room for a file viewer docked beside the chat; under it the viewer covers the page, as on a phone */
const MIN_DOCK = MIN_W + 300;

type Box = { x: number; y: number; w: number; h: number };
type Weights = Record<string, number[]>;
type Handle = {
  /** the split node this divider belongs to, and the kid on its near side */
  path: string;
  i: number;
  dir: 'row' | 'col';
  /** the node's box, and how far along it the divider sits (both fractions) */
  box: Box;
  at: number;
  ws: number[];
  /** least px either neighbour may shrink to */
  min: [number, number];
};
const FULL: Box = { x: 0, y: 0, w: 1, h: 1 };

/** least room a subtree needs, px */
function minOf(t: PaneTree): { w: number; h: number } {
  if ('paneId' in t) return { w: MIN_W, h: MIN_H };
  const kids = t.kids.map(minOf);
  const sum = (k: 'w' | 'h') => kids.reduce((n, m) => n + m[k], 0);
  const max = (k: 'w' | 'h') => Math.max(...kids.map((m) => m[k]));
  return t.dir === 'row' ? { w: sum('w'), h: max('h') } : { w: max('w'), h: sum('h') };
}

/** the tree's shape, panes aside: sizes are remembered per shape, not per tab */
const sig = (t: PaneTree): string => ('paneId' in t ? 'p' : `${t.dir[0]}(${t.kids.map(sig).join('')})`);

function place(t: PaneTree, box: Box, path: string, weights: Weights, leaves: Map<string, Box>, handles: Handle[]) {
  if ('paneId' in t) {
    leaves.set(t.paneId, box);
    return;
  }
  const saved = weights[path];
  // herdr's own proportions until a divider is dragged
  const ws = saved?.length === t.kids.length ? saved : t.kids.map((k) => Math.max(1, k.size));
  const total = ws.reduce((a, b) => a + b, 0);
  let off = 0;
  t.kids.forEach((k, i) => {
    const f = ws[i] / total;
    if (i > 0) {
      const m = (n: PaneTree) => (t.dir === 'row' ? minOf(n).w : minOf(n).h);
      handles.push({ path, i: i - 1, dir: t.dir, box, at: off, ws, min: [m(t.kids[i - 1]), m(k)] });
    }
    const kb = t.dir === 'row'
      ? { x: box.x + off * box.w, y: box.y, w: f * box.w, h: box.h }
      : { x: box.x, y: box.y + off * box.h, w: box.w, h: f * box.h };
    place(k, kb, `${path}.${i}`, weights, leaves, handles);
    off += f;
  });
}

const pct = (n: number) => `${(n * 100).toFixed(4)}%`;
const boxStyle = (b: Box): CSSProperties => ({ left: pct(b.x), top: pct(b.y), width: pct(b.w), height: pct(b.h) });

const sizeKey = (shape: string) => `herdr.cols.${shape}`;
function loadWeights(shape: string): Weights {
  try {
    const j = JSON.parse(localStorage.getItem(sizeKey(shape)) ?? 'null');
    if (j && typeof j === 'object' && !Array.isArray(j)) return j as Weights;
  } catch {}
  return {};
}
function saveWeights(shape: string, w: Weights) {
  try {
    if (Object.keys(w).length) localStorage.setItem(sizeKey(shape), JSON.stringify(w));
    else localStorage.removeItem(sizeKey(shape));
  } catch {}
}

export function Columns({
  pane,
  agent,
  roster,
  file,
  signals,
  act,
  sideBySide,
  onActivate,
  onShown,
  onBack,
  onOpened,
  onGone,
}: {
  /** the route's pane: the active one */
  pane: string;
  agent: Agent | undefined;
  /** `agents` here is every pane the web can show: agents and plain terminals (rosterPanes) */
  roster: Roster;
  file: string | null;
  signals?: SignalSnapshot;
  act?: (key: string, action: string) => Promise<unknown>;
  /** the user's switch: off = always one chat at a time */
  sideBySide: boolean;
  /** a chat was clicked or focused into */
  onActivate: (paneId: string) => void;
  /** which panes are on screen together ([] when it is one chat) */
  onShown: (paneIds: string[]) => void;
  onBack: () => void;
  /** a pane split off one of these: show it once the roster has it */
  onOpened: (paneId: string) => void;
  /** a plain terminal ended or was closed */
  onGone: (paneId: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // the tab as herdr has it; a herdr blip empties the roster for a moment,
  // and that must not unmount the neighbours, so the last good tree is kept
  const tab = agent && (roster.tabs ?? []).find((t) => t.tabId === agent.tabId && (t.host ?? '') === (agent.host ?? ''));
  const live = agent ? tabTree(tab, roster.agents) : undefined;
  const kept = useRef<PaneTree | null>(null);
  if (live !== undefined) kept.current = live;
  else if (kept.current && !treePanes(kept.current).includes(pane)) kept.current = null;
  const tree = kept.current;

  const need = tree ? minOf(tree) : null;
  const fits = !!need && size.w >= need.w && size.h >= need.h;
  const shown = sideBySide && fits && tree ? tree : null;
  const ids = shown ? treePanes(shown) : [pane];
  const multi = ids.length > 1;
  const shape = shown ? sig(shown) : '';

  const shownKey = multi ? ids.join(' ') : '';
  useEffect(() => {
    onShown(shownKey ? shownKey.split(' ') : []);
  }, [shownKey, onShown]);
  useEffect(() => () => onShown([]), [onShown]);

  // the active chat changed under the keyboard (a pill, the list, a push):
  // focus sitting in the old one follows to the new one
  useEffect(() => {
    const col = document.activeElement?.closest<HTMLElement>('.col');
    if (col && col.dataset.pane !== pane) focusHome({ soft: false });
  }, [pane]);

  // divider positions, per split node, remembered per tree shape
  const [weights, setWeights] = useState<{ shape: string; w: Weights }>(() => ({ shape, w: loadWeights(shape) }));
  const w = weights.shape === shape ? weights.w : loadWeights(shape);
  useEffect(() => setWeights({ shape, w: loadWeights(shape) }), [shape]);

  // an open file gives the active chat the whole area (its own viewer split)
  const leaves = new Map<string, Box>();
  const handles: Handle[] = [];
  if (shown && !file) place(shown, FULL, 'r', w, leaves, handles);
  else leaves.set(pane, FULL);

  const drag = (h: Handle) => (e: RPointerEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (e.button !== 0 || !el) return;
    e.preventDefault();
    const grip = e.currentTarget;
    grip.setPointerCapture(e.pointerId);
    const row = h.dir === 'row';
    const start = row ? e.clientX : e.clientY;
    const total = h.ws.reduce((a, b) => a + b, 0);
    const extent = row ? h.box.w * el.clientWidth : h.box.h * el.clientHeight; // the node, px
    const pair = h.ws[h.i] + h.ws[h.i + 1];
    const pairPx = (pair / total) * extent;
    const aPx = (h.ws[h.i] / total) * extent;
    const lo = Math.min(h.min[0], pairPx / 2);
    const hi = pairPx - Math.min(h.min[1], pairPx / 2);
    let next = w;
    const move = (ev: PointerEvent) => {
      const px = Math.max(lo, Math.min(hi, aPx + (row ? ev.clientX : ev.clientY) - start));
      const ws = h.ws.slice();
      ws[h.i] = (pair * px) / pairPx;
      ws[h.i + 1] = pair - ws[h.i];
      next = { ...w, [h.path]: ws };
      setWeights({ shape, w: next });
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      saveWeights(shape, next);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  };
  const reset = (h: Handle) => () => {
    const { [h.path]: _gone, ...rest } = w;
    setWeights({ shape, w: rest });
    saveWeights(shape, rest);
  };

  return (
    <div ref={ref} className={`cols ${multi ? 'multi' : ''}`}>
      {ids.map((id) => {
        const active = id === pane;
        const box = leaves.get(id);
        const activate = active ? undefined : () => onActivate(id);
        return (
          <div
            key={id}
            className={`col ${active ? 'active' : ''}`}
            data-pane={id}
            hidden={!box}
            style={box ? boxStyle(box) : undefined}
            onPointerDownCapture={activate}
            onFocusCapture={activate}
          >
            <PaneView
              paneId={id}
              pane={active ? agent : roster.agents.find((a) => a.paneId === id)}
              active={active}
              file={active ? file : null}
              solo={!multi}
              dock={size.w >= MIN_DOCK}
              signals={signals}
              roster={roster}
              act={act}
              onBack={onBack}
              onOpened={onOpened}
              onGone={onGone}
            />
          </div>
        );
      })}
      {handles.map((h) => {
        const row = h.dir === 'row';
        return (
          <div
            key={`${h.path}:${h.i}`}
            className={`col-handle ${row ? 'v' : 'h'}`}
            role="separator"
            aria-orientation={row ? 'vertical' : 'horizontal'}
            title="drag to resize · double-click to reset"
            style={row
              ? { left: pct(h.box.x + h.at * h.box.w), top: pct(h.box.y), height: pct(h.box.h) }
              : { top: pct(h.box.y + h.at * h.box.h), left: pct(h.box.x), width: pct(h.box.w) }}
            onPointerDown={drag(h)}
            onDoubleClick={reset(h)}
          />
        );
      })}
    </div>
  );
}
