// Signals come from probes we wrote and from the push door, where any script
// (or an overseer model) can post any JSON. The renderers assume the shapes
// in types.ts, so everything is forced into them here, once, on the way in:
// a bad block is dropped, never thrown on. One malformed tracker face used to
// blank the whole page on every client until its TTL ran out.
import type { Face, FaceBlock, Signal, SignalItem } from './types';

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strs = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === 'string');
const labelled = (v: unknown): Record<string, unknown>[] =>
  arr(v).map(obj).filter((x): x is Record<string, unknown> => !!x && typeof x.label === 'string');

function normalizeBlock(raw: unknown): FaceBlock | null {
  const b = obj(raw);
  if (!b) return null;
  const label = str(b.label);
  switch (b.t) {
    case 'split': {
      const parts = labelled(b.parts).filter((p) => num(p.amount) != null);
      return parts.length ? ({ ...b, t: 'split', label, parts } as FaceBlock) : null;
    }
    case 'steps': {
      const steps = strs(b.steps);
      return steps.length ? ({ ...b, t: 'steps', label, steps, at: num(b.at) ?? 0, note: str(b.note) } as FaceBlock) : null;
    }
    case 'segs':
    case 'links':
    case 'heads': {
      const items = labelled(b.items);
      return items.length ? ({ ...b, label, items } as FaceBlock) : null;
    }
    default:
      return null;
  }
}

export function normalizeFace(raw: unknown): Face | undefined {
  const f = obj(raw);
  if (!f) return undefined;
  const due = obj(f.due);
  const date = str(due?.date);
  const recap = obj(f.recap);
  return {
    why: str(f.why),
    holder: (['you', 'agent', 'external', 'none'] as const).find((h) => h === f.holder),
    next: str(f.next),
    // the due chip does date maths on this: ISO day or nothing
    due: date && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) ? { label: str(due?.label), date } : null,
    asOf: str(f.asOf),
    blocks: arr(f.blocks).map(normalizeBlock).filter((b): b is FaceBlock => !!b),
    sources: arr(f.sources).map(obj).filter((s): s is Record<string, unknown> => !!s && typeof s.label === 'string' && typeof s.ref === 'string') as Face['sources'],
    recap: recap
      ? { goal: str(recap.goal), previously: strs(recap.previously), now: str(recap.now), coming: strs(recap.coming), loose: strs(recap.loose) }
      : undefined,
  };
}

/** null = not a signal at all (no key): drop it */
export function normalizeSignal(raw: unknown): Signal | null {
  const s = obj(raw);
  if (!s || typeof s.key !== 'string' || !s.key) return null;
  const out = { ...s } as unknown as Signal;
  out.title = str(s.title) ?? s.key.split(':').slice(1).join(':');
  if (s.detail != null && typeof s.detail !== 'string') out.detail = String(s.detail);
  if (s.host != null && typeof s.host !== 'string') out.host = '';
  const at = obj(s.attach);
  out.attach = at ? { cwd: str(at.cwd), repoRoot: str(at.repoRoot), paneId: str(at.paneId) } as Signal['attach'] : undefined;
  if (s.items != null) {
    out.items = arr(s.items).map(obj).filter((i): i is Record<string, unknown> => !!i)
      .map((i, n) => ({ ...i, id: str(i.id) ?? String(n), label: str(i.label) ?? '', sub: i.sub == null ? undefined : String(i.sub) })) as unknown as SignalItem[];
  }
  if (s.actions != null) out.actions = strs(s.actions);
  if (s.history != null && !Array.isArray(s.history)) (out as { history?: unknown }).history = [];
  if (s.face != null) out.face = normalizeFace(s.face);
  return out;
}
