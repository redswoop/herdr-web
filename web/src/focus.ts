/* Keyboard focus, in one place.

   On a mouse-and-keyboard machine the composer is home: focus returns to it
   whenever a chat opens, an overlay closes, or a click leaves focus on some
   button. A chat that is waiting on a card (blocked prompt, rewind, resume)
   has the CARD as home instead: digits answer it, arrows walk its options.

   With chats side by side, home is the active column's composer or card.

   Typing with focus anywhere else lands in the composer. Tab does not walk
   every control: it steps between a few regions (composer → card → session
   list), and inside a dialog it stays in the dialog. Touch devices are left
   alone: focusing a field there raises the keyboard. */

const TOUCH = matchMedia('(pointer: coarse)').matches;

// anything that owns the keyboard while it is up
const OVERLAYS = '.modal-backdrop, .mode-pop, .lightbox, .file-viewer:not(.docked)';
const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled):not([type=hidden]), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

const shown = (el: Element | null): el is HTMLElement => el instanceof HTMLElement && el.getClientRects().length > 0;
const overlay = () => [...document.querySelectorAll<HTMLElement>(OVERLAYS)].filter(shown).pop() ?? null;
// With chats side by side (Columns) "the" composer and "the" card are the
// active column's: a card that comes up in a neighbour never takes the keys.
const activeCol = () => document.querySelector<HTMLElement>('.col.active');
const composerIn = (root: ParentNode) => [...root.querySelectorAll<HTMLTextAreaElement>('.composer textarea')].find(shown) ?? null;
const cardIn = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('.blocked-card')].find(shown) ?? null;
// a pane shown as its terminal (TermScreen): xterm's own hidden textarea takes the keys
const termIn = (root: ParentNode) => {
  const screen = [...root.querySelectorAll<HTMLElement>('.term-screen')].find(shown);
  return screen?.querySelector<HTMLTextAreaElement>('textarea.xterm-helper-textarea') ?? null;
};
const inTerm = (el: Element | null) => !!el?.closest('.term-screen');
const composer = () => composerIn(activeCol() ?? document);
const term = () => termIn(activeCol() ?? document.querySelector('.detail') ?? document.createDocumentFragment());
const card = () => cardIn(activeCol() ?? document.querySelector('.detail') ?? document.createDocumentFragment());
const editable = (el: Element | null) =>
  el instanceof HTMLElement && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);

let typedAt = 0;

function focus(el: HTMLElement) {
  // a card is a plain div: focusable by script, not a Tab stop of its own
  if (el.classList.contains('blocked-card') && !el.hasAttribute('tabindex')) el.tabIndex = -1;
  if (document.activeElement !== el) el.focus({ preventScroll: true });
}

/**
 * Put focus where the keyboard is most useful. `soft` (the default) never
 * takes focus from a field someone is using: a card that appears while you
 * are mid-sentence must not turn your next keystroke into an answer.
 */
export function focusHome({ soft = true }: { soft?: boolean } = {}): boolean {
  if (TOUCH || overlay()) return false;
  const c = card();
  const ta = composer();
  // a draft in the composer means you are writing: the card waits its turn
  // (it is one Tab away), so a digit in your sentence can never answer it
  // a pane shown as its terminal has neither: the terminal is home
  const target = (c && !ta?.value ? c : ta ?? c) ?? term();
  if (!target) return false;
  const active = document.activeElement;
  if (target === c && active && c.contains(active)) return true; // already somewhere in the card
  // a field in a column that is no longer the active one is not "in use":
  // the route moved on (a split, a pane that just finished loading)
  const stale = !!active?.closest('.col') && active.closest('.col') !== activeCol();
  if (soft && !stale && editable(active)) {
    if (inTerm(active)) return active === target || !!activeCol()?.contains(active) ? false : (focus(target), true);
    if (active !== ta || target === ta) return false;
    if (Date.now() - typedAt < 1500) return false;
  }
  focus(target);
  return true;
}

/** focus home on the next frame (after React has painted what changed) */
export function focusHomeSoon() {
  requestAnimationFrame(() => focusHome());
}

function ringStops(): HTMLElement[] {
  const list = [...document.querySelectorAll<HTMLElement>('.sidebar .session')].filter(shown);
  const row = list.find((b) => b.classList.contains('active')) ?? list[0];
  const deckRow = [...document.querySelectorAll<HTMLElement>('.deck .arow-body')].find(shown);
  // every chat on screen, left to right: Tab walks composer → card per
  // column, then the list. Focus landing in a column makes it the active one.
  const cols = [...document.querySelectorAll<HTMLElement>('.col')].filter(shown);
  const chats = cols.length ? cols.flatMap((c) => [composerIn(c), cardIn(c), termIn(c)]) : [composer(), card(), term()];
  return [...chats, row, deckRow].filter((e): e is HTMLElement => !!e);
}

const regionOf = (el: Element | null, stops: HTMLElement[]) =>
  stops.findIndex((s) => s === el || s.contains(el) || (el?.closest('.sidebar') && s.closest('.sidebar')) || (el?.closest('.deck') && s.closest('.deck')) || (!!el?.closest('.composer') && el.closest('.composer') === s.closest('.composer')));

function onTab(e: KeyboardEvent) {
  const active = document.activeElement as HTMLElement | null;
  const back = e.shiftKey;
  const over = overlay();
  if (over) {
    // stay inside the dialog: wrap at either end
    const f = [...over.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(shown);
    if (!f.length) return;
    const i = active ? f.indexOf(active) : -1;
    if (i === -1 || (!back && i === f.length - 1) || (back && i === 0)) {
      e.preventDefault();
      f[back ? f.length - 1 : 0].focus();
    }
    return;
  }
  const stops = ringStops();
  if (stops.length < 2) return;
  const c = card();
  if (c && active && c.contains(active)) {
    // inside a card Tab walks its own controls, and leaves at the ends
    const f = [...c.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(shown);
    const i = f.indexOf(active);
    const leaving = active === c ? back || !f.length : back ? i === 0 : i === f.length - 1;
    if (!leaving) {
      if (active === c) { e.preventDefault(); f[0].focus(); }
      return;
    }
  } else if (editable(active) && !active?.closest('.composer')) {
    return; // some other field (a rename box): leave Tab to the browser
  }
  const at = regionOf(active, stops);
  const next = at === -1 ? (back ? stops.length - 1 : 0) : (at + (back ? stops.length - 1 : 1)) % stops.length;
  e.preventDefault();
  focus(stops[next]);
}

/** Step to the next (or previous) region of the Tab ring. A terminal keeps
 *  Tab for the program in it, so it steps out with its own chord (TermScreen). */
export function stepRegion(back: boolean) {
  const stops = ringStops();
  if (stops.length < 2) return;
  const at = regionOf(document.activeElement, stops);
  const next = at === -1 ? 0 : (at + (back ? stops.length - 1 : 1)) % stops.length;
  focus(stops[next]);
}

function onKey(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing) return;
  const active = document.activeElement as HTMLElement | null;
  if (editable(active)) typedAt = Date.now();
  if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) return onTab(e);
  if (overlay()) {
    // the key may be what closes it (Esc, Enter): pick focus up afterwards
    if (e.key === 'Escape' || e.key === 'Enter') focusHomeSoon();
    return;
  }

  const c = card();
  const inCard = !!(c && active && c.contains(active)) && !editable(active);
  const mod = e.ctrlKey || e.metaKey || e.altKey;

  if (inCard && !mod) {
    // digits answer by the number the prompt itself shows
    if (/^[0-9]$/.test(e.key)) {
      const hits = c!.querySelectorAll<HTMLButtonElement>(`button.option[data-n="${e.key}"]:not(:disabled)`);
      if (hits.length === 1) { e.preventDefault(); hits[0].click(); }
      return; // a digit with no option is swallowed: never leaks into the composer as text
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const opts = [...c!.querySelectorAll<HTMLElement>('button.option:not(:disabled)')].filter(shown);
      if (!opts.length) return;
      const i = opts.indexOf(active!);
      const n = e.key === 'ArrowDown' ? Math.min(opts.length - 1, i + 1) : Math.max(0, i === -1 ? 0 : i - 1);
      e.preventDefault();
      opts[n].focus();
      return;
    }
  }

  // session list: arrows walk the rows
  if (!mod && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && active?.matches('.sidebar .session')) {
    const rows = [...document.querySelectorAll<HTMLElement>('.sidebar .session')].filter(shown);
    const n = rows.indexOf(active) + (e.key === 'ArrowDown' ? 1 : -1);
    if (rows[n]) { e.preventDefault(); rows[n].focus(); rows[n].scrollIntoView({ block: 'nearest' }); }
    return;
  }

  if (editable(active)) return;
  const ta = composer() ?? term();
  if (!ta) return;

  if (e.key === 'Escape') { if (focusHome({ soft: false })) e.preventDefault(); return; }
  // paste with focus elsewhere: move first, the paste event follows focus
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'v') { ta.focus({ preventScroll: true }); return; }
  if (mod || e.key.length !== 1) return;
  // Space/Enter belong to a focused button; everything else is typing
  if (e.key === ' ' && active && active !== document.body && active !== c) return;
  ta.focus({ preventScroll: true }); // no preventDefault: the character lands in the field
  typedAt = Date.now();
}

// A mouse click leaves focus on whatever was clicked; hand it back, unless
// the click opened something, landed in a field, or was a text selection.
function onClick(e: MouseEvent) {
  if (e.detail === 0) return; // keyboard activation: keep the keyboard's place
  // media keeps its own keys (space to play, arrows to seek)
  if (e.target instanceof Element && e.target.closest('video, audio')) return;
  requestAnimationFrame(() => {
    if (editable(document.activeElement)) return;
    const sel = getSelection();
    if (sel && !sel.isCollapsed) return; // focusing a field would drop the selection
    focusHome();
  });
}

/** install the document-level handlers; returns the uninstaller */
export function installFocus(): () => void {
  if (TOUCH) return () => {};
  document.addEventListener('keydown', onKey);
  document.addEventListener('click', onClick);
  return () => {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('click', onClick);
  };
}
