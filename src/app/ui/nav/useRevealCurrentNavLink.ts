import { useLayoutEffect, type RefObject } from 'react';

/** Reveal the mounted current row once for a navigation, after the list restores its offset. */
export function useRevealCurrentNavLink(
  viewport: HTMLElement | RefObject<HTMLElement | null> | null,
  revealKey?: string
) {
  useLayoutEffect(() => {
    if (!viewport || revealKey === undefined) return;
    const element = 'current' in viewport ? viewport.current : viewport;
    // PageScroll sets scroll padding to the sticky chrome's height.
    element?.querySelector('a[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [viewport, revealKey]);
}
