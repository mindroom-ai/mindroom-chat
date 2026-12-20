import { useCallback, useLayoutEffect, useMemo, useState } from 'react';

const VIEWPORT_CAP =
  'calc(100dvh - 1rem - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))';

/** Measure a rail or top-bar menu's anchor and cap its height to the space PopOut can use. */
export function useViewportMenuPlacement(
  anchor: HTMLElement,
  below: boolean,
  {
    remeasureOnLayout = false,
    followAppViewport = false,
  }: {
    remeasureOnLayout?: boolean;
    followAppViewport?: boolean;
  } = {}
) {
  const measure = useCallback(() => {
    const root = document.documentElement;
    const rect = anchor.getBoundingClientRect();
    // Measure in app coordinates; the account surface follows visual panning through CSS.
    const offsetTop = followAppViewport
      ? parseFloat(getComputedStyle(root).getPropertyValue('--app-viewport-offset-top')) || 0
      : 0;
    return {
      anchorRect: offsetTop
        ? new DOMRect(rect.x, rect.y - offsetTop, rect.width, rect.height)
        : rect,
      viewportHeight: root.clientHeight || window.innerHeight,
    };
  }, [anchor, followAppViewport]);
  const [{ anchorRect, viewportHeight }, setMeasured] = useState(measure);
  useLayoutEffect(() => {
    const onResize = () => setMeasured(measure());
    // The quick switcher also remeasures before paint, on open or when its anchor changes.
    if (remeasureOnLayout) onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [measure, remeasureOnLayout]);

  const maxBlockSize = useMemo(() => {
    const limits = [VIEWPORT_CAP];
    if (followAppViewport) {
      // Keep the native layout cap when there is no narrower visual viewport.
      const reserved = `${Math.max(0, anchorRect.bottom) + 16}px`;
      limits.push(`calc(var(--app-height, calc(100dvh + ${reserved})) - ${reserved})`);
    }
    // Leave an 8 px viewport margin and, when above or below the anchor, PopOut's 8 px gap.
    const available = below
      ? Math.max(viewportHeight - anchorRect.bottom, anchorRect.top) - 16
      : Math.max(anchorRect.bottom, viewportHeight - anchorRect.top) - 8;
    if (viewportHeight > 0 && available > 0) limits.unshift(`${Math.floor(available)}px`);
    return limits.length > 1 ? `min(${limits.join(', ')})` : VIEWPORT_CAP;
  }, [anchorRect, viewportHeight, below, followAppViewport]);

  return { anchorRect, maxBlockSize };
}
