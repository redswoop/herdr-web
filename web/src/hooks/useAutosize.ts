import { useCallback, useLayoutEffect, type RefObject } from 'react';

/** A textarea exactly as tall as its text, up to its CSS max-height; only past
 *  that does it scroll (and carries `data-capped`, for whatever sits on it).
 *
 *  Two traps this exists for. Everything here is border-box and scrollHeight
 *  leaves the border out, so `height = scrollHeight` is always 2px short and
 *  the box scrolls forever. And the text is not the only thing that moves the
 *  height: so do the column's width, the text-size pref and a late webfont. */
export function useAutosize(ref: RefObject<HTMLTextAreaElement | null>, value: string) {
  const fit = useCallback(() => {
    const ta = ref.current;
    if (!ta || !ta.offsetWidth) return; // in a hidden column: fitted when it shows
    ta.style.overflowY = 'hidden'; // a bar would narrow the text while we measure
    ta.style.height = 'auto';
    const want = ta.scrollHeight + ta.offsetHeight - ta.clientHeight;
    ta.style.height = `${want}px`;
    const capped = ta.offsetHeight < want - 1;
    ta.style.overflowY = capped ? 'auto' : 'hidden';
    ta.toggleAttribute('data-capped', capped);
  }, [ref]);

  useLayoutEffect(fit, [fit, value]);

  useLayoutEffect(() => {
    const ta = ref.current;
    if (!ta) return;
    let width = ta.offsetWidth;
    const ro = new ResizeObserver(() => {
      if (ta.offsetWidth === width) return; // our own height change
      width = ta.offsetWidth;
      fit();
    });
    ro.observe(ta);
    addEventListener('resize', fit); // the cap is a share of the window height
    addEventListener('herdr-prefs', fit);
    document.fonts?.addEventListener('loadingdone', fit);
    return () => {
      ro.disconnect();
      removeEventListener('resize', fit);
      removeEventListener('herdr-prefs', fit);
      document.fonts?.removeEventListener('loadingdone', fit);
    };
  }, [ref, fit]);
}
