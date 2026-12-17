import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  DIR_SORTS,
  dirDesc,
  dirOrderLabel,
  dirOrderQuery,
  fetchPlaces,
  fmtSize,
  fmtStamp,
  formatDirOrder,
  nextDirOrder,
  parseDirOrder,
  getPlatform,
  mediaSiblings,
  togglePin,
  type DirOrder,
  type Pic,
  type Places,
} from '@herdr/shared';
import { md } from '../md';
import { hide as veilAgain } from '../veil';
import type { FileInfo } from '../types';
import { ContextMenu, menuAt, type MenuItem, type MenuState } from './ui/ContextMenu';
import { Pop } from './ui/Pop';

const fileUrl = (path: string, cwd: string | null, raw = false) =>
  `/api/file${raw ? '/raw' : ''}?path=${encodeURIComponent(path)}&cwd=${encodeURIComponent(cwd ?? '')}`;

/** where a sideways step lands: a file, and the chat picture it is (if one) */
type To = { path: string; pic: string | null };
const NO_PICS: Pic[] = [];
const NO_DEAD: ReadonlySet<string> = new Set();

// folder sort is a per-device habit, like the text sizes
const ORDER_KEY = 'herdr.dirSort';

/** Full-screen read-only view of a file on the host. Hash-routed
 *  (#/agent/<pane>/file/<path>) so back closes it; relative paths resolve
 *  against the session cwd server-side and the resolved path lands in the
 *  editable header field — a wrong cwd guess is visible and fixable in place. */
export function FileViewer({
  path,
  cwd,
  docked,
  veil = false,
  history,
  stream = NO_PICS,
  pic = null,
  onClose,
  onNavigate,
  onStep,
  onLoaded,
  onRemoveHist,
}: {
  path: string;
  cwd: string | null;
  /** true → fills a split pane (desktop); false → full-screen overlay (phone) */
  docked: boolean;
  /** the session is in NSFW mode: pictures and videos open blurred (veil.ts) */
  veil?: boolean;
  /** resolved paths previously viewed in this pane, most recent first */
  history: string[];
  onClose: () => void;
  onNavigate: (path: string) => void;
  /** every picture the chat drew, in reading order */
  stream?: Pic[];
  /** the one of them this viewer was opened on: ‹ › then walk the chat, not
   *  the file's folder. null → folder paging, as for any other file */
  pic?: string | null;
  /** a sideways step to a sibling image/video: replaces the route instead of
   *  stacking it, so back still leaves the viewer in one go. `pic` names the
   *  chat picture stepped to (null: a folder step, or leaving the chat scope) */
  onStep?: (path: string, pic: string | null) => void;
  onLoaded: (resolvedPath: string) => void;
  onRemoveHist: (path: string) => void;
}) {
  const [info, setInfo] = useState<FileInfo | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  const [edit, setEdit] = useState(path);
  const [histOpen, setHistOpen] = useState(false);
  const closeHist = useCallback(() => setHistOpen(false), []);
  const histRef = useRef<HTMLButtonElement>(null);
  const [order, setOrder] = useState(() => parseDirOrder(getPlatform().kv.get(ORDER_KEY)));
  const saveOrder = (o: DirOrder) => {
    setOrder(o);
    getPlatform().kv.set(ORDER_KEY, formatDirOrder(o));
  };
  const pickOrder = (key: DirOrder['sort']) => saveOrder(nextDirOrder(order, key));
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  // the whole sort lives in one menu (a fourth column won't fit a phone);
  // size/date stay as clickable column captions where the columns are
  const sortItems = (): MenuItem[] => [
    ...DIR_SORTS.map((s) => ({
      label: order.sort === s.key ? `${s.label} ${dirDesc(order) ? '↓' : '↑'}` : s.label,
      current: order.sort === s.key,
      run: () => pickOrder(s.key),
    })),
    {
      label: order.foldersFirst ? '✓ folders first' : 'folders first',
      current: order.foldersFirst,
      run: () => saveOrder({ ...order, foldersFirst: !order.foldersFirst }),
    },
  ];

  // a step through siblings keeps the current picture up until the next one's
  // meta lands (no "loading…" flash), and isn't a recent-files entry
  const steppingRef = useRef(false);
  // chat pictures that turned out to be gone (a wiped scratchpad): stepped over
  const [dead, setDead] = useState<ReadonlySet<string>>(NO_DEAD);
  const walk = useRef<{ dir: 1 | -1; good: To | null }>({ dir: 1, good: null });
  const chatRef = useRef({ stream, pic, dead });
  chatRef.current = { stream, pic, dead };
  useEffect(() => {
    let gone = false;
    const stepping = steppingRef.current;
    steppingRef.current = false;
    if (!stepping) {
      setInfo(null);
      setErr(null);
      setRaw(false);
    }
    setEdit(path);
    fetch(fileUrl(path, cwd) + dirOrderQuery(order))
      .then(async (r) => {
        const j = await r.json();
        if (gone) return;
        if (!r.ok) {
          // stepped onto a chat picture that no longer exists: keep walking
          // the same way; none left that way → back to the one still up
          const c = chatRef.current;
          const at = stepping ? c.stream.findIndex((p) => p.id === c.pic) : -1;
          if (at < 0) return setErr(j.error ?? r.statusText);
          const gone = new Set(c.dead).add(path);
          setDead(gone);
          let to: To | null = null;
          for (let i = at + walk.current.dir; i >= 0 && i < c.stream.length && !to; i += walk.current.dir) {
            if (!gone.has(c.stream[i].path)) to = { path: c.stream[i].path, pic: c.stream[i].id };
          }
          to ??= walk.current.good;
          if (to) {
            steppingRef.current = true;
            (onStep ?? onNavigate)(to.path, to.pic);
          }
        } else {
          setErr(null);
          setInfo(j);
          setEdit(j.path);
          walk.current.good = { path, pic: chatRef.current.pic };
          if (!stepping) onLoaded(j.path);
        }
      })
      .catch((e) => {
        if (!gone) setErr(String(e));
      });
    return () => {
      gone = true;
    };
    // `order` is read here but is not a dependency: the sort is a
    // folder-listing concern (the effect below re-lists), and re-running
    // this one would blank an open file and GET it again
  }, [path, cwd]);
  const orderRef = useRef(order);
  useEffect(() => {
    if (orderRef.current === order) return;
    orderRef.current = order;
    if (info?.kind !== 'dir') return;
    let gone = false;
    fetch(fileUrl(info.path, null) + dirOrderQuery(order))
      .then(async (r) => {
        const j = await r.json();
        if (!gone && r.ok) setInfo(j);
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [order, info]);

  // ⌂ the session's project root + the host's pinned folders
  const [places, setPlaces] = useState<Places | null>(null);
  useEffect(() => {
    let gone = false;
    void fetchPlaces(cwd).then((p) => !gone && setPlaces(p));
    return () => {
      gone = true;
    };
  }, [cwd]);
  const here = info?.kind === 'dir' ? info.path : null;
  const pinned = !!here && !!places?.pins.some((p) => p.path === here);
  const flipPin = async (dir: string) => {
    if (!places) return;
    const pins = await togglePin(places, dir);
    if (pins) setPlaces({ ...places, pins });
    else getPlatform().notifyError('could not save pins');
  };
  const leaf = (p: string) => p.split('/').filter(Boolean).pop() || p;

  const isMd = /\.(md|markdown)$/i.test(info?.path ?? path);
  const parent = (p: string) => p.replace(/\/[^/]+\/?$/, '') || '/';
  const join = (dir: string, name: string) => `${dir === '/' ? '' : dir}/${name}`;

  // ---- images + videos: page sideways through the folder, blow up to the window
  const media = info?.kind === 'image' || info?.kind === 'video' ? info.kind : null;
  const [sibs, setSibs] = useState<{ dir: string; kind: string; items: string[] } | null>(null);
  const sibDir = media && info ? parent(info.path) : null;
  useEffect(() => {
    if (!sibDir || !media) return;
    if (sibs?.dir === sibDir && sibs.kind === media) return;
    let gone = false;
    fetch(fileUrl(sibDir, null) + dirOrderQuery(order))
      .then(async (r) => {
        const j = (await r.json()) as FileInfo;
        if (gone || !r.ok) return;
        setSibs({ dir: sibDir, kind: media, items: mediaSiblings(sibDir, j.entries ?? [], media) });
      })
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [sibDir, media, order]);
  const fIdx = media && sibs && sibs.dir === sibDir && sibs.kind === media ? sibs.items.indexOf(info!.path) : -1;
  const fCount = fIdx >= 0 ? sibs!.items.length : 0;
  // …or, opened off a thumbnail in the chat, through the chat's pictures
  const live = dead.size ? stream.filter((p) => !dead.has(p.path)) : stream;
  const cIdx = media === 'image' && pic ? live.findIndex((p) => p.id === pic) : -1;
  const chat = cIdx >= 0;
  const cur = chat ? live[cIdx] : null;
  // this picture is in the chat too: the scope can flip either way
  const inChat =
    cur ?? (media === 'image' ? (live.find((p) => p.path === path || p.path === info!.path) ?? null) : null);
  const idx = chat ? cIdx : fIdx;
  const count = chat ? live.length : fCount;
  const at = (i: number): To | null =>
    i < 0 || i >= count ? null : chat ? { path: live[i].path, pic: live[i].id } : { path: sibs!.items[i], pic: null };
  const prevTo = idx >= 0 ? at(idx - 1) : null;
  const nextTo = idx >= 0 ? at(idx + 1) : null;
  const step = (to: To | null, dir: 1 | -1 = 1) => {
    if (!to) return;
    walk.current.dir = dir;
    // the same file twice in a row is no fetch: nothing would clear the flag
    if (to.path !== path) steppingRef.current = true;
    (onStep ?? onNavigate)(to.path, to.pic);
  };
  const flipScope = () => {
    if (chat) step({ path, pic: null });
    else if (inChat) step({ path, pic: inChat.id });
  };
  // the next picture is likely next: warm it
  const warm = media === 'image' && nextTo ? nextTo.path : null;
  useEffect(() => {
    if (warm) new Image().src = fileUrl(warm, cwd, true);
  }, [warm, cwd]);

  const [lightbox, setLightbox] = useState(false);
  useEffect(() => {
    if (info && !media) setLightbox(false);
  }, [info, media]);
  // a video keeps its playhead (and play state) across the move in or out
  const handoff = useRef<{ t: number; playing: boolean } | null>(null);
  const vidRef = useRef<HTMLVideoElement>(null);
  const toggleLightbox = (on: boolean) => {
    const v = vidRef.current;
    handoff.current = v ? { t: v.currentTime, playing: !v.paused } : null;
    setLightbox(on);
  };

  const keyRef = useRef({ prevTo, nextTo, lightbox, step, toggleLightbox });
  keyRef.current = { prevTo, nextTo, lightbox, step, toggleLightbox };
  useEffect(() => {
    if (!media) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      // a field keeps its arrows, but an EMPTY one has no use for them: focus
      // rests in the composer, and ←/→ must still page from there
      const field = el.closest<HTMLElement>('input, textarea, select, [contenteditable="true"]');
      if (field && ((field as HTMLInputElement).value ?? 'x') !== '') return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const k = keyRef.current;
      const dir = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
      if (dir) {
        e.preventDefault(); // a focused <video> would seek instead
        k.step(dir < 0 ? k.prevTo : k.nextTo, dir);
      } else if (e.key === 'Escape' && k.lightbox) {
        e.stopPropagation(); // capture phase on window: nothing else hears this Esc
        k.toggleLightbox(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [media]);

  // touch: a horizontal flick steps; a drag along a video's control strip
  // (the bottom quarter) is scrubbing, not a swipe
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const swipedAt = useRef(0); // the click that ends a swipe isn't a tap
  const tap = (fn: () => void) => () => {
    if (Date.now() - swipedAt.current > 300) fn();
  };
  const swipeHandlers = {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType === 'mouse') return;
      const r = e.currentTarget.getBoundingClientRect();
      const onVideo = (e.target as HTMLElement).tagName === 'VIDEO';
      swipe.current = onVideo && e.clientY > r.bottom - r.height / 4 ? null : { x: e.clientX, y: e.clientY };
    },
    onPointerUp: (e: PointerEvent<HTMLElement>) => {
      const s = swipe.current;
      swipe.current = null;
      if (!s) return;
      const dx = e.clientX - s.x;
      const dy = e.clientY - s.y;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        swipedAt.current = Date.now();
        if (dx < 0) step(nextTo, 1);
        else step(prevTo, -1);
      }
    },
  };

  const mediaEl = (where: 'inline' | 'lightbox') => {
    if (!info || !media) return null;
    const src = fileUrl(info.path, null, true);
    return media === 'image' ? (
      <img
        key={info.path}
        className={where === 'inline' ? 'file-img' : 'lb-media'}
        src={src}
        alt={info.path}
        onClick={tap(() => toggleLightbox(where === 'inline'))}
      />
    ) : (
      // playsInline: iOS otherwise hijacks into its fullscreen player on tap
      <video
        key={info.path}
        ref={vidRef}
        className={where === 'inline' ? 'file-video' : 'lb-media'}
        src={src}
        controls
        playsInline
        preload="metadata"
        onLoadedMetadata={(e) => {
          const h = handoff.current;
          handoff.current = null;
          if (!h) return;
          e.currentTarget.currentTime = h.t;
          if (h.playing) void e.currentTarget.play().catch(() => {});
        }}
      />
    );
  };
  const stepper = (): ReactNode =>
    count > 1 && (
      <>
        <button className="media-step prev" aria-label="previous" disabled={!prevTo} onClick={() => step(prevTo, -1)}>
          ‹
        </button>
        <button className="media-step next" aria-label="next" disabled={!nextTo} onClick={() => step(nextTo, 1)}>
          ›
        </button>
      </>
    );
  const counter = count > 1 ? `${idx + 1} / ${count}` : '';
  // which set ‹ › walk; a button only when this picture is in both
  const scope = (): ReactNode =>
    inChat && (
      <button
        className="media-scope"
        title={chat ? 'paging the pictures of this chat — switch to its folder' : 'paging its folder — switch to the pictures of this chat'}
        onClick={flipScope}
      >
        {chat ? 'chat' : 'folder'} ⇄
      </button>
    );
  // what the chat was doing when this picture landed; a click goes to it there
  const context = (where: 'inline' | 'lightbox'): ReactNode =>
    cur &&
    (cur.prompt || cur.note) && (
      <button
        className={`media-ctx ${where === 'lightbox' ? 'lb-ctx' : ''}`}
        title="show it in the chat"
        onClick={() => (where === 'lightbox' ? toggleLightbox(false) : onClose())}
      >
        {cur.prompt && <span className="ctx-prompt">› {cur.prompt}</span>}
        {cur.note && <span className="ctx-note">{cur.note}</span>}
      </button>
    );

  return (
    <div className={`file-viewer ${docked ? 'docked' : ''} ${veil ? 'nsfw' : ''}`}>
      <header className="bar file-bar">
        <button className="ghost file-close" aria-label="close file" onClick={onClose}>
          <span className="only-narrow">←</span>
          <span className="only-wide">✕</span>
        </button>
        <input
          className="file-path"
          value={edit}
          spellCheck={false}
          onChange={(e) => setEdit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && edit.trim()) onNavigate(edit.trim());
          }}
        />
        {veil && media && info && (
          // the touch route back to blurred (mouse: Alt+click, or the corner button)
          <button className="ghost file-toggle veil-again" title="blur this again" onClick={() => veilAgain(info.path)}>
            blur
          </button>
        )}
        {places && (
          <button
            className={`ghost file-toggle file-home ${info?.path === places.home ? 'dim' : ''}`}
            aria-label="project home"
            title={places.home}
            onClick={() => onNavigate(places.home)}
          >
            ⌂
          </button>
        )}
        {info?.kind === 'text' && isMd && (
          <button className="ghost file-toggle" onClick={() => setRaw((r) => !r)}>
            {raw ? 'pretty' : 'raw'}
          </button>
        )}
        {media && (
          <button className="ghost file-toggle" aria-label="full window" onClick={() => toggleLightbox(true)}>
            ⤢
          </button>
        )}
        {(info?.kind === 'binary' || info?.kind === 'image' || info?.kind === 'video' || info?.kind === 'audio') && (
          <a className="ghost file-toggle" href={fileUrl(info.path, null, true)} download>
            ⬇
          </a>
        )}
        {history.length > 0 && (
          <button
            ref={histRef}
            className={`ghost file-toggle ${histOpen ? 'on' : ''}`}
            aria-label="recently viewed"
            onClick={() => setHistOpen((o) => !o)}
          >
            🕘
          </button>
        )}
        <Pop open={histOpen && history.length > 0} onClose={closeHist} anchor={histRef} align="right" className="file-hist">
          {history.map((p) => (
            <div key={p} className={`hist-row ${p === (info?.path ?? '') ? 'cur' : ''}`}>
              <button
                className="hist-path"
                title={p}
                onClick={() => {
                  setHistOpen(false);
                  onNavigate(p);
                }}
              >
                {p}
              </button>
              <button className="hist-x" aria-label={`forget ${p}`} onClick={() => onRemoveHist(p)}>
                ✕
              </button>
            </div>
          ))}
        </Pop>
      </header>

      <div className="scroll file-body">
        {err && <div className="empty">{err}</div>}
        {!err && !info && <div className="empty">loading…</div>}

        {info?.kind === 'text' &&
          (isMd && !raw ? (
            <div
              className="file-md"
              dangerouslySetInnerHTML={{
                __html: md(info.content ?? '', {
                  // a picture the document refers to is served off its folder
                  image: (s) => fileUrl(/^[~/]/.test(s) ? s : join(parent(info.path), s), null, true),
                }),
              }}
              onClick={(e) => {
                const a = (e.target as HTMLElement).closest('[data-file]') as HTMLElement | null;
                if (!a?.dataset.file) return;
                e.preventDefault();
                // relative links in a document resolve against ITS directory
                const p = a.dataset.file;
                onNavigate(/^[~/]/.test(p) ? p : join(parent(info.path), p));
              }}
            />
          ) : (
            <pre className="file-pre">{info.content}</pre>
          ))}
        {info?.truncated && (
          <div className="file-note">showing first 512 KB of {fmtSize(info.size)}</div>
        )}

        {media && (
          <div className="media-stage" {...swipeHandlers}>
            {lightbox && media === 'video' ? (
              <div className="empty">playing full window</div>
            ) : (
              mediaEl('inline')
            )}
            {!lightbox && stepper()}
          </div>
        )}
        {/* docked, the transcript beside it already says this */}
        {media && !docked && !lightbox && context('inline')}
        {info?.kind === 'audio' && (
          <audio className="file-audio" src={fileUrl(info.path, null, true)} controls preload="metadata" />
        )}

        {info?.kind === 'binary' && (
          <div className="empty">binary file · {fmtSize(info.size)}</div>
        )}
        {info?.kind === 'special' && <div className="empty">not a regular file</div>}

        {info?.kind === 'dir' && (
          <div className="file-dir">
            {places && (
              <nav className="places" aria-label="pinned places">
                {places.pins.map((p) => (
                  <button
                    key={p.pin}
                    className={`place ${p.path === here ? 'here' : ''}`}
                    title={p.path}
                    onClick={() => onNavigate(p.path)}
                    onContextMenu={(e) =>
                      setMenu(menuAt(e, p.pin, [{ label: 'Unpin', danger: true, run: () => void flipPin(p.path) }]))
                    }
                  >
                    ★ {leaf(p.pin)}
                  </button>
                ))}
                <button
                  className={`place pin ${pinned ? 'on' : ''}`}
                  aria-pressed={pinned}
                  onClick={() => void flipPin(info.path)}
                >
                  {pinned ? '★ pinned' : '☆ pin this folder'}
                </button>
              </nav>
            )}
            <div className="dir-head">
              <button
                className="dir-col dir-name dir-sort"
                aria-label="sort"
                aria-haspopup="menu"
                onClick={(e) => setMenu(menuAt(e, 'sort', sortItems()))}
              >
                ⇅ {dirOrderLabel(order)}
                {!order.foldersFirst && <span className="dir-mix"> · folders mixed</span>}
              </button>
              {DIR_SORTS.filter((s) => s.key === 'size' || s.key === 'mtime').map((s) => (
                <button
                  key={s.key}
                  className={`dir-col dir-${s.key} ${order.sort === s.key ? 'on' : ''}`}
                  aria-label={`sort by ${s.label}`}
                  onClick={() => pickOrder(s.key)}
                >
                  {s.label}
                  {order.sort === s.key && <span className="dir-arrow">{dirDesc(order) ? '↓' : '↑'}</span>}
                </button>
              ))}
            </div>
            {info.path !== '/' && (
              <button className="dir-row" onClick={() => onNavigate(parent(info.path))}>
                <span className="dir-name">
                  <span className="file-ico">📁</span> ..
                </span>
              </button>
            )}
            {info.entries?.map((e) => (
              <button key={e.name} className="dir-row" onClick={() => onNavigate(join(info.path, e.name))}>
                <span className="dir-name" title={e.name}>
                  <span className="file-ico">{e.dir ? '📁' : '📄'}</span> {e.name}
                  {e.dir ? '/' : ''}
                </span>
                <span className="dir-size">{e.dir ? '' : fmtSize(e.size)}</span>
                <span className="dir-mtime" title={e.mtime ? new Date(e.mtime).toLocaleString() : ''}>
                  {fmtStamp(e.mtime)}
                </span>
              </button>
            ))}
            {info.clipped && <div className="file-note">listing clipped at 1000 entries</div>}
          </div>
        )}
      </div>

      {info && info.kind !== 'dir' && (
        <footer className="file-meta">
          {scope()}
          {counter && <span className="media-count">{counter} · </span>}
          {fmtSize(info.size)} · {new Date(info.mtime).toLocaleString()}
        </footer>
      )}
      {lightbox &&
        media &&
        info &&
        // under one wrapper, like ContextMenu: skins restyle body's children
        createPortal(
          <div className="ctx-layer">
            <div className={`lightbox ${veil ? 'nsfw' : ''}`} role="dialog" aria-label="full window" {...swipeHandlers}>
              <div className="lb-backdrop" onClick={tap(() => toggleLightbox(false))} />
              {mediaEl('lightbox')}
              <div className="lb-top">
                <span className="lb-name" title={info.path}>
                  {info.path.split('/').pop()}
                  {counter && <span className="lb-count"> · {counter}</span>}
                </span>
                {scope()}
                {veil && (
                  <button className="veil-again" title="blur this again" onClick={() => veilAgain(info.path)}>
                    blur
                  </button>
                )}
                <button className="lb-close" aria-label="close full window" onClick={() => toggleLightbox(false)}>
                  ✕
                </button>
              </div>
              {stepper()}
              {context('lightbox')}
            </div>
          </div>,
          document.body,
        )}
      <ContextMenu menu={menu} onClose={closeMenu} />
    </div>
  );
}
