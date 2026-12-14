import { useLayoutEffect, type RefObject } from 'react';
import { FILTER_SPACE_BELOW } from './RoomThreadOverview.css';

/** Keep an open toolbar panel inside the bar when either one changes size or the bar wraps. */
export const useKeepInsideToolbar = (panelRef: RefObject<HTMLElement | null>, open: boolean) => {
  useLayoutEffect(() => {
    if (!open) return undefined;
    const panel = panelRef.current;
    const anchor = panel?.parentElement;
    const bar = anchor?.closest('[role="toolbar"]');
    if (!panel || !anchor || !bar) return undefined;

    const place = () => {
      // The panel starts at the wrapper's inline start. Use that layout anchor rather than
      // subtracting a translate that may not yet be reflected in the panel's rect during focus.
      const bounds = bar.getBoundingClientRect();
      const { left, right, top, bottom } = anchor.getBoundingClientRect();
      const { width } = panel.getBoundingClientRect();
      const start = getComputedStyle(anchor).direction === 'rtl' ? right - width : left;
      const shift = Math.max(bounds.left - start, Math.min(0, bounds.right - start - width));
      const belowBar = Math.max(0, bounds.bottom - bottom);
      panel.style.translate = shift || belowBar ? `${shift}px ${belowBar}px` : '';
      // offsetTop ignores the translation. Keep all of the panel reachable after a wrap.
      const room = window.innerHeight - (top + anchor.clientTop + panel.offsetTop + belowBar);
      panel.style.setProperty(FILTER_SPACE_BELOW, `${Math.max(0, Math.floor(room))}px`);
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place);
    observer?.observe(bar);
    observer?.observe(anchor);
    observer?.observe(panel);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('resize', place);
      observer?.disconnect();
    };
  }, [panelRef, open]);
};
