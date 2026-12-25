import { useCallback, useLayoutEffect, useMemo, useState } from 'react';

const VIEWPORT_CAP =
  'calc(100dvh - 1rem - var(--app-inset-top, env(safe-area-inset-top, 0px)) - env(safe-area-inset-bottom, 0px))';

/** Measure a rail or top-bar menu's anchor and cap its height to the space PopOut can use. */
export function useViewportMenuPlacement(
  anchor: HTMLElement,
  below: boolean,
  { remeasureOnLayout = false }: { remeasureOnLayout?: boolean } = {}
) {
  const measure = useCallback(
    () => ({
      anchorRect: anchor.getBoundingClientRect(),
      viewportHeight: document.documentElement.clientHeight || window.innerHeight,
    }),
    [anchor]
  );
  const [{ anchorRect, viewportHeight }, setMeasured] = useState(measure);
  useLayoutEffect(() => {
    const onResize = () => setMeasured(measure());
    // The quick switcher also remeasures before paint, on open or when its anchor changes.
    if (remeasureOnLayout) onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [measure, remeasureOnLayout]);

  const maxBlockSize = useMemo(() => {
    if (viewportHeight <= 0) return VIEWPORT_CAP;
    // Leave an 8 px viewport margin and, when above or below the anchor, PopOut's 8 px gap.
    const available = below
      ? Math.max(viewportHeight - anchorRect.bottom, anchorRect.top) - 16
      : Math.max(anchorRect.bottom, viewportHeight - anchorRect.top) - 8;
    return available > 0 ? `min(${Math.floor(available)}px, ${VIEWPORT_CAP})` : VIEWPORT_CAP;
  }, [anchorRect, viewportHeight, below]);

  return { anchorRect, maxBlockSize };
}
