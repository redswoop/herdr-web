/* NSFW mode. Anything under an element with class `nsfw` draws its pictures
 * and videos blurred (style.css); a click lifts the blur off that one, and
 * the next click does whatever a click did before. One pair of document
 * listeners covers every surface (transcript thumbs, the file viewer and its
 * lightbox portal, markdown images, the Capra transcript page) without a
 * prop through each of them.
 *
 * What you have lifted is remembered by file for the life of the page, so a
 * thumb you revealed opens in the viewer already clear. A reload re-blurs.
 *
 * Putting one back: Alt+click it, the small button that rides its corner
 * under the mouse, or `blur` in the viewer's bar (the touch route). */
type Media = HTMLImageElement | HTMLVideoElement;
const MEDIA = 'img, video';
const shown = new Set<string>();

/** the file behind a media element: the raw route's ?path=, else the URL */
function keyOf(el: Media): string {
  const src = el.currentSrc || el.src;
  try {
    const u = new URL(src, location.href);
    return u.searchParams.get('path') ?? u.pathname + u.search;
  } catch {
    return src;
  }
}

/** the still-blurred media a click on `t` means: itself, or the one picture
 *  inside the button/figure it landed on (Enter on a focused thumb) */
function veiledAt(t: EventTarget | null): Media | null {
  if (!(t instanceof Element) || !t.closest('.nsfw')) return null;
  const el = t.matches(MEDIA)
    ? t
    : t.matches('button, figure')
      ? t.querySelector(`:is(${MEDIA}):not(.unveiled)`)
      : null;
  return el && !el.classList.contains('unveiled') ? (el as Media) : null;
}

/** blur one file again, wherever it is on the page */
export function hide(key: string, tell = true) {
  shown.delete(key);
  for (const el of document.querySelectorAll<Media>(`.unveiled:is(${MEDIA})`)) {
    if (keyOf(el) === key) el.classList.remove('unveiled');
  }
  unpin();
  if (tell) document.dispatchEvent(new CustomEvent('herdr-veil', { detail: key }));
}

const clearAt = (t: EventTarget | null): Media | null =>
  t instanceof Element && t.matches(`.unveiled:is(${MEDIA})`) && t.closest('.nsfw') ? (t as Media) : null;

/* the corner button: one element for the whole page, parked on whichever
 * revealed picture the mouse is over (an <img> can't hold a child) */
let btn: HTMLButtonElement | null = null;
let pinned: Media | null = null;
function unpin() {
  pinned = null;
  if (btn) btn.hidden = true;
}
function pin(el: Media) {
  if (!btn) {
    btn = document.createElement('button');
    btn.className = 'veil-btn';
    btn.type = 'button';
    btn.textContent = 'blur';
    btn.title = 'blur this picture again (or Alt+click it)';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (pinned) hide(keyOf(pinned));
    });
    btn.addEventListener('pointerleave', unpin);
    document.body.appendChild(btn);
  }
  pinned = el;
  const r = el.getBoundingClientRect();
  btn.hidden = false;
  btn.style.top = `${Math.max(4, r.top + 6)}px`;
  // by its right edge, not a transform: the app's button:active rule owns transform
  btn.style.right = `${Math.max(4, document.documentElement.clientWidth - r.right + 6)}px`;
}
function onOver(e: PointerEvent) {
  if (e.pointerType !== 'mouse') return;
  if (e.target === btn) return;
  const el = clearAt(e.target);
  if (el) pin(el);
  else if (pinned) unpin();
}

function onClick(e: MouseEvent) {
  const clear = e.altKey ? clearAt(e.target) : null;
  if (clear) {
    e.preventDefault();
    e.stopPropagation();
    hide(keyOf(clear));
    return;
  }
  const el = veiledAt(e.target);
  if (!el) return;
  // the reveal is the whole click: no viewer, no lightbox, no play
  e.preventDefault();
  e.stopPropagation();
  const key = keyOf(el);
  shown.add(key);
  el.classList.add('unveiled');
  // the Capra page tells its host, so the native viewer opens it clear too
  document.dispatchEvent(new CustomEvent('herdr-unveil', { detail: key }));
  // the mouse is already on it, so no pointerover is coming: park the button now
  if ((e as PointerEvent).pointerType === 'mouse' && e.target === el) pin(el);
}

/** a picture that (re)loads takes the state of the file it now shows: a
 *  remount keeps what you lifted, a reused element doesn't leak it */
function onLoad(e: Event) {
  const t = e.target;
  if (t instanceof HTMLImageElement || t instanceof HTMLVideoElement) {
    t.classList.toggle('unveiled', shown.has(keyOf(t)));
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('click', onClick, true);
  document.addEventListener('load', onLoad, true);
  document.addEventListener('loadedmetadata', onLoad, true);
  document.addEventListener('pointerover', onOver, true);
  // the button is fixed to the window: anything that moves the picture drops it
  document.addEventListener('scroll', unpin, true);
  window.addEventListener('resize', unpin);
}

/** blur everything again (turning the mode on means "hide it", including
 *  what was lifted earlier) */
export function reveil() {
  shown.clear();
  for (const el of document.querySelectorAll('.unveiled')) el.classList.remove('unveiled');
  unpin();
}
