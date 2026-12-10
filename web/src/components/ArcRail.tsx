import { useState } from 'react';
import type { Signal, SignalSnapshot } from '../types';
import { FaceBlockView, HOLDER, daysTo, md } from './Deck';

const KEY = 'herdr.arcRail';
const bare = (k: string) => k.replace(/@[\w-]+$/, '');

/** the tracker this session belongs to: attached by pane, else by folder */
export function trackFor(signals: SignalSnapshot | undefined, paneId: string, cwd?: string | null): Signal | null {
  const tracks = (signals?.signals ?? []).filter((s) => bare(s.key).startsWith('track:') && s.face);
  return (
    tracks.find((t) => t.attach?.paneId === paneId)
    ?? (cwd ? tracks.find((t) => t.attach?.cwd && (cwd === t.attach.cwd || cwd.startsWith(`${t.attach.cwd}/`))) : undefined)
    ?? null
  );
}

/**
 * The session's side rail: the arc's "Previously on…" card. Re-entry, not
 * narrative: goal, the events that got us here, where it stands, the one next
 * move, what is coming, with the face blocks as the artifacts.
 */
export function ArcRail({ track }: { track: Signal }) {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(KEY) !== 'closed'; } catch { return true; } });
  const toggle = () => setOpen((o) => { try { localStorage.setItem(KEY, o ? 'closed' : 'open'); } catch {} return !o; });
  const f = track.face!;
  const r = f.recap;
  const holder = f.holder ? HOLDER[f.holder] : null;
  const days = f.due?.date ? daysTo(f.due.date) : null;
  if (!open) {
    return (
      <aside className={`arc-rail closed st-${track.state}`}>
        <button className="arc-tab" onClick={toggle} title={`${track.title}: ${f.next ?? ''}`} aria-expanded={false}>
          <span>{track.title}</span>{holder && <i>{holder.glyph}</i>}
        </button>
      </aside>
    );
  }
  return (
    <aside className={`arc-rail st-${track.state}`}>
      <header className="arc-head">
        <span className="arc-title">{track.title}</span>
        {f.asOf && <span className="sub arc-asof">{f.asOf}</span>}
        <button className="ghost arc-close" onClick={toggle} aria-label="collapse the rail" aria-expanded>»</button>
      </header>
      {r?.goal && <div className="arc-goal"><span className="arc-k">goal</span>{r.goal}</div>}

      {r?.previously?.length ? (
        <section className="arc-sec">
          <h4>previously</h4>
          <ol className="arc-beats past">{r.previously.map((b, i) => <li key={i}>{b}</li>)}</ol>
        </section>
      ) : null}

      <section className="arc-sec arc-now">
        <h4>now</h4>
        <p>{r?.now ?? track.detail}</p>
      </section>

      <section className={`arc-sec arc-next st-${track.state}`}>
        <h4>
          next{holder && <span className="arc-holder">{holder.glyph} {holder.label}</span>}
          {days != null && f.due && <span className={`tcell-due ${days <= 7 ? 'soon' : days <= 21 ? 'near' : ''}`} title={f.due.label}>{md(f.due.date)} · {days}d</span>}
        </h4>
        <p>{f.next}</p>
      </section>

      <section className="arc-sec arc-blocks">
        {f.blocks.map((b, i) => <FaceBlockView key={i} b={b} full />)}
      </section>

      {r?.coming?.length ? (
        <section className="arc-sec">
          <h4>coming up</h4>
          <ol className="arc-beats ahead">{r.coming.map((b, i) => <li key={i}>{b}</li>)}</ol>
        </section>
      ) : null}
      {r?.loose?.length ? (
        <section className="arc-sec">
          <h4>loose ends</h4>
          <ul className="arc-beats loose">{r.loose.map((b, i) => <li key={i}>{b}</li>)}</ul>
        </section>
      ) : null}

      {f.sources?.length ? (
        <details className="stile-more arc-src">
          <summary className="sub">{f.sources.length} sources{f.why ? ' · why this view' : ''}</summary>
          {f.why && <div className="fb-why sub">overseer: {f.why}</div>}
          <ul className="fb-sources">{f.sources.map((s, i) => <li key={i}><span>{s.label}</span> <code>{s.ref}</code></li>)}</ul>
        </details>
      ) : null}
    </aside>
  );
}
