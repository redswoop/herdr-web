/* The terminal's look, taken from the skin it sits in.

   xterm.js paints on a canvas and wants literal colours and a literal font,
   so nothing here is a new palette: every entry is a CSS expression over the
   tokens the page already has (style.css's, re-pointed by the cyberdos skin),
   resolved against the terminal's own element. Switch skin or palette and the
   terminal follows.

   The sixteen ANSI colours are spread over the skin's roles rather than a
   rainbow: red is the chrome/alarm colour, yellow the signal, cyan and blue
   the two "live" tones, green the ok tone, magenta a warm tint of the chrome.
   Change a role here and every terminal changes. */
import type { ITheme } from '@xterm/xterm';

const RED = 'var(--chrome, var(--blocked))';
const YELLOW = 'var(--signal, var(--working))';
const BLUE = 'var(--active, var(--accent))';
const CYAN = 'var(--live, color-mix(in srgb, var(--accent) 55%, var(--done)))';
const GREEN = 'var(--done)';
const MAGENTA = `color-mix(in srgb, ${RED} 62%, var(--text))`;
const bright = (c: string) => `color-mix(in srgb, ${c} 76%, white)`;

export const TERM_COLORS: Partial<Record<keyof ITheme & string, string>> = {
  background: 'var(--bg)',
  foreground: 'var(--text)',
  cursor: 'var(--accent)',
  cursorAccent: 'var(--bg)',
  selectionBackground: 'color-mix(in srgb, var(--accent) 36%, var(--bg))',
  selectionInactiveBackground: 'color-mix(in srgb, var(--accent) 20%, var(--bg))',
  black: 'var(--surface-3)',
  red: RED,
  green: GREEN,
  yellow: YELLOW,
  blue: BLUE,
  magenta: MAGENTA,
  cyan: CYAN,
  white: 'color-mix(in srgb, var(--text) 72%, var(--sub))',
  // dim text (comments, shell autosuggestions) has to stay readable on --bg
  brightBlack: 'color-mix(in srgb, var(--sub) 78%, var(--bg))',
  brightRed: bright(RED),
  brightGreen: bright(GREEN),
  brightYellow: bright(YELLOW),
  brightBlue: bright(BLUE),
  brightMagenta: bright(MAGENTA),
  brightCyan: bright(CYAN),
  brightWhite: 'var(--text)',
};

/** the skin's monospace, then faces that carry what it lacks: box drawing,
 *  powerline and prompt icons (a Nerd Font, when the machine has one) */
const FONT_TAIL = '"Symbols Nerd Font Mono", "Symbols Nerd Font", "JetBrainsMono Nerd Font", "Noto Sans Mono", "DejaVu Sans Mono", monospace';
/** px at text size 1; scaled by the prefs' ui and code knobs like every mono block */
const FONT_PX = 13;

let canvas: CanvasRenderingContext2D | null | undefined;
/** any CSS colour (rgb(), color(srgb …) from a color-mix) → #rrggbb */
function hex(color: string): string | null {
  if (canvas === undefined) {
    const c = document.createElement('canvas');
    c.width = c.height = 1;
    canvas = c.getContext('2d', { willReadFrequently: true });
  }
  if (!canvas) return null;
  canvas.clearRect(0, 0, 1, 1);
  canvas.fillStyle = '#000';
  canvas.fillStyle = color;
  canvas.fillRect(0, 0, 1, 1);
  const [r, g, b] = canvas.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`;
}

export interface TermLook {
  theme: ITheme;
  fontFamily: string;
  fontSize: number;
}

/** Resolve the look against `host` (an element inside the skin). */
export function termLook(host: HTMLElement): TermLook {
  const probe = document.createElement('span');
  probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;font-family:var(--mono);font-size:calc(${FONT_PX}px * var(--fs-ui, 1) * var(--fs-code, 1))`;
  host.appendChild(probe);
  const cs = getComputedStyle(probe);
  const theme: Record<string, string> = {};
  for (const [role, expr] of Object.entries(TERM_COLORS)) {
    probe.style.color = expr as string;
    const c = hex(cs.color);
    if (c) theme[role] = c;
  }
  const mono = cs.fontFamily || 'monospace';
  const fontSize = Math.max(8, Math.round(parseFloat(cs.fontSize) * 2) / 2 || FONT_PX);
  probe.remove();
  return { theme: theme as ITheme, fontFamily: `${mono}, ${FONT_TAIL}`, fontSize };
}

/** the first face of a font stack, for document.fonts.load */
export const firstFace = (stack: string) => stack.split(',')[0]?.trim() ?? 'monospace';
