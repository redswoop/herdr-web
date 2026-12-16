/* A herdr pane as a real terminal: xterm.js drawing the pane's own attach
   stream (server: lib/term.js, /api/term/<pane>), keys going straight back.

   While this is attached the pane takes THIS element's size (herdr gives the
   pty to the attached client), and goes back to the TUI's size when we let
   go. So we let go when nobody is looking: the page hidden for a few seconds
   detaches, coming back attaches again.

   herdr allows one attached client per terminal. We never take a terminal
   from another window uninvited: a refused attach shows who has it and a
   button, and being displaced shows the same. No tug of war.

   Mouse reporting stays off in the browser (herdr turns it on for every
   attached client, and an attach types a report it does not understand into
   the program): drag selects like any text on the page, and the wheel goes
   to the server, which walks herdr's scrollback or, for claude on the
   alternate screen, hands claude the wheel (server.js serveTerminal). */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { termUrl } from '@herdr/shared';
import { focusHomeSoon, stepRegion } from '../focus';
import { firstFace, termLook } from '../term-theme';

type Phase =
  | { at: 'connecting' }
  | { at: 'open' }
  /** nobody looking: detached so the TUI has its size back */
  | { at: 'parked' }
  /** the socket dropped; trying again */
  | { at: 'lost' }
  | { at: 'busy' | 'taken' | 'exited' | 'gone' | 'error'; message: string };

const MOUSE_MODES = new Set([9, 1000, 1002, 1003, 1005, 1006, 1015, 1016]);
const RETRY_MS = [400, 1000, 2000, 5000];
/** hidden this long → detach */
const PARK_MS = 4000;

const enc = new TextEncoder();

export function TermScreen({
  paneId,
  active,
  onGone,
}: {
  paneId: string;
  /** the pane the keyboard belongs to (the route's pane) */
  active: boolean;
  /** the pane's program ended, or the pane is not there */
  onGone?: (paneId: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>({ at: 'connecting' });
  const againRef = useRef<((takeover: boolean) => void) | null>(null);
  const goneRef = useRef(onGone);
  goneRef.current = onGone;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let dead = false;
    let ws: WebSocket | null = null;
    let retry = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let parkTimer: ReturnType<typeof setTimeout> | undefined;
    let ended = false; // the server said why: no blind reconnect
    let busyRetried = false;
    let parked = false;

    const look = termLook(el);
    const term = new Terminal({
      allowProposedApi: true,
      cols: 80,
      rows: 24,
      scrollback: 0, // herdr keeps the history; the wheel asks it
      cursorBlink: true,
      fontFamily: look.fontFamily,
      fontSize: look.fontSize,
      lineHeight: 1.15,
      theme: look.theme,
      macOptionIsMeta: true,
      rescaleOverlappingGlyphs: true,
      customGlyphs: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    try {
      // the GPU renderer draws box and powerline glyphs itself, whatever the
      // font lacks; without WebGL the DOM renderer carries on
      const gl = new WebglAddon();
      gl.onContextLoss(() => gl.dispose());
      term.loadAddon(gl);
    } catch {}

    // herdr asks every attached client for mouse reports. Refuse them here.
    const noMouse = (params: (number | number[])[]) => params.length > 0 && params.every((p) => typeof p === 'number' && MOUSE_MODES.has(p));
    const hooks = [
      term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, noMouse),
      // a program's OSC 52 (vim yank, tmux) → the clipboard, where the page may write it
      term.parser.registerOscHandler(52, (data) => {
        const b64 = data.slice(data.indexOf(';') + 1);
        if (b64 && b64 !== '?' && navigator.clipboard) {
          try {
            const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
            void navigator.clipboard.writeText(new TextDecoder().decode(bytes)).catch(() => {});
          } catch {}
        }
        return true;
      }),
    ];

    const send = (data: Uint8Array | string) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(data);
    };
    const sendSize = () => send(JSON.stringify({ t: 'r', c: term.cols, r: term.rows }));
    const onData = term.onData((d) => send(enc.encode(d)));
    const onBinary = term.onBinary((d) => send(Uint8Array.from(d, (c) => c.charCodeAt(0) & 0xff)));
    const onResize = term.onResize(sendSize);

    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown') return true;
      const k = e.key;
      // out of the terminal without the mouse: the same ring Tab walks elsewhere
      if (e.ctrlKey && e.shiftKey && !e.altKey && (k === 'ArrowLeft' || k === 'ArrowRight')) {
        e.preventDefault();
        stepRegion(k === 'ArrowLeft');
        return false;
      }
      // a newline in the prompt, as every agent TUI reads it (Alt+Enter)
      if (k === 'Enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        send(enc.encode('\x1b\r'));
        return false;
      }
      if (e.ctrlKey && e.shiftKey && !e.altKey && k.toLowerCase() === 'c') {
        e.preventDefault();
        const sel = term.getSelection();
        if (sel) {
          if (navigator.clipboard) void navigator.clipboard.writeText(sel).catch(() => document.execCommand('copy'));
          else document.execCommand('copy');
        }
        return false;
      }
      // the browser's own paste (xterm wraps it for the program): leave it be
      if (e.ctrlKey && e.shiftKey && !e.altKey && k.toLowerCase() === 'v') return false;
      return true;
    });

    let wheelPx = 0;
    term.attachCustomWheelEventHandler((e) => {
      const cell = el.querySelector<HTMLElement>('.xterm-screen')?.clientHeight;
      const rowPx = cell && term.rows ? cell / term.rows : 17;
      wheelPx += e.deltaMode === WheelEvent.DOM_DELTA_LINE ? e.deltaY * rowPx : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? e.deltaY * rowPx * term.rows : e.deltaY;
      const lines = Math.trunc(wheelPx / rowPx);
      if (lines) {
        wheelPx -= lines * rowPx;
        // the cell under the pointer (1-based), for a program that takes the wheel itself
        const box = el.querySelector<HTMLElement>('.xterm-screen')?.getBoundingClientRect();
        const at = (v: number, lo: number, span: number, n: number) => Math.max(1, Math.min(n, Math.floor(((v - lo) / (span || 1)) * n) + 1));
        const x = box ? at(e.clientX, box.left, box.width, term.cols) : 1;
        const y = box ? at(e.clientY, box.top, box.height, term.rows) : 1;
        send(JSON.stringify({ t: 'w', n: -lines, x, y })); // wheel up = back in history
      }
      e.preventDefault();
      return false;
    });

    const refit = () => {
      if (dead || !el.clientWidth || !el.clientHeight) return; // hidden: keep the last size
      try {
        fit.fit();
      } catch {}
    };
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(refit);
    });
    ro.observe(el);

    const connect = (takeover = false) => {
      if (dead) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      const old = ws;
      ws = null;
      old?.close();
      ended = false;
      refit();
      setPhase({ at: 'connecting' });
      const u = new URL(termUrl(paneId), location.href);
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
      u.searchParams.set('cols', String(term.cols));
      u.searchParams.set('rows', String(term.rows));
      if (takeover) u.searchParams.set('takeover', '1');
      const sock = new WebSocket(u);
      sock.binaryType = 'arraybuffer';
      ws = sock;
      sock.onmessage = (ev) => {
        if (sock !== ws) return;
        if (typeof ev.data !== 'string') return term.write(new Uint8Array(ev.data as ArrayBuffer));
        let m: { t?: string; reason?: string; message?: string };
        try {
          m = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (m.t === 'open') {
          retry = 0;
          setPhase({ at: 'open' });
          sendSize(); // the element may have moved while the socket came up
        } else if (m.t === 'end') {
          ended = true;
          const reason = (m.reason ?? 'error') as 'busy' | 'taken' | 'exited' | 'gone' | 'error';
          // our own previous socket (a reload, a remount) may still be letting go
          if (reason === 'busy' && !busyRetried) {
            busyRetried = true;
            retryTimer = setTimeout(() => connect(false), 500);
            return;
          }
          setPhase({ at: reason, message: m.message ?? '' });
          if (reason === 'exited' || reason === 'gone') goneRef.current?.(paneId);
        }
      };
      sock.onclose = () => {
        if (sock !== ws || dead) return;
        ws = null;
        if (ended) return;
        if (document.hidden) {
          parked = true; // nobody is looking: pick it up when they are back
          return setPhase({ at: 'parked' });
        }
        setPhase({ at: 'lost' });
        retryTimer = setTimeout(() => connect(false), RETRY_MS[Math.min(retry, RETRY_MS.length - 1)]);
        retry += 1;
      };
    };
    againRef.current = (takeover) => {
      busyRetried = true;
      connect(takeover);
    };

    const onVisibility = () => {
      clearTimeout(parkTimer);
      if (document.hidden) {
        parkTimer = setTimeout(() => {
          if (!document.hidden || dead) return;
          if (!ws && !retryTimer) return; // already stopped, with its reason on screen
          clearTimeout(retryTimer);
          parked = true;
          ws?.close(); // onclose sees document.hidden and does not reconnect
          ws = null;
          setPhase({ at: 'parked' });
        }, PARK_MS);
      } else if (parked) {
        parked = false;
        connect(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    // the skin, a palette or a text-size knob changed: repaint in it
    const relook = () => {
      if (dead) return;
      const l = termLook(el);
      term.options.theme = l.theme;
      term.options.fontFamily = l.fontFamily;
      term.options.fontSize = l.fontSize;
      refit();
    };
    const mo = new MutationObserver(relook);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] });
    addEventListener('herdr-theme', relook);
    addEventListener('herdr-prefs', relook);
    // a web font that lands after the first measure changes the cell size
    void document.fonts?.load(`${look.fontSize}px ${firstFace(look.fontFamily)}`).then(relook, () => {});

    // StrictMode mounts twice in dev: do not attach for the mount that is about to go
    const start = setTimeout(() => {
      if (!document.hidden) return connect(false);
      parked = true;
      setPhase({ at: 'parked' });
    }, 40);

    return () => {
      dead = true;
      clearTimeout(start);
      clearTimeout(retryTimer);
      clearTimeout(parkTimer);
      cancelAnimationFrame(raf);
      ro.disconnect();
      mo.disconnect();
      removeEventListener('herdr-theme', relook);
      removeEventListener('herdr-prefs', relook);
      document.removeEventListener('visibilitychange', onVisibility);
      againRef.current = null;
      ws?.close();
      ws = null;
      for (const h of [...hooks, onData, onBinary, onResize]) h.dispose();
      term.dispose();
    };
  }, [paneId]);

  // the keyboard follows the active pane into its terminal
  useEffect(() => {
    if (active) focusHomeSoon();
  }, [active, paneId, phase.at]);

  const again = useCallback((takeover: boolean) => againRef.current?.(takeover), []);

  const note = ((): { text: string; action?: string; takeover?: boolean } | null => {
    switch (phase.at) {
      case 'open':
        return null;
      case 'connecting':
        return { text: 'attaching…' };
      case 'lost':
        return { text: 'connection lost · reconnecting…' };
      case 'parked':
        return { text: 'detached while the page was hidden' };
      case 'busy':
        return { text: 'this terminal is open in another window', action: 'use it here', takeover: true };
      case 'taken':
        return { text: 'another window took this terminal', action: 'take it back', takeover: true };
      case 'exited':
        return { text: 'the program in this pane ended' };
      case 'gone':
        return { text: 'this pane is gone' };
      default:
        return { text: phase.message || 'the terminal stopped', action: 'try again', takeover: false };
    }
  })();

  return (
    <div className={`term-screen ${phase.at}`} data-phase={phase.at}>
      <div ref={box} className="term-box" />
      {note && (
        <div className={`term-note ${note.action ? 'ask' : ''}`} role="status">
          <span>{note.text}</span>
          {note.action && (
            <button className="chip" onClick={() => again(!!note.takeover)}>
              {note.action}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
