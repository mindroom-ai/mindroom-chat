import { useLayoutEffect, type RefObject } from 'react';

export function revealCurrentNavLink(viewport: HTMLElement | null): boolean {
  const link = viewport?.querySelector('a[aria-current="page"]');
  // PageScroll sets scroll padding to the sticky chrome's height.
  link?.scrollIntoView?.({ block: 'nearest' });
  return !!link;
}

/** Reveal the mounted current row once for a navigation, after the list restores its offset. */
export function useRevealCurrentNavLink(
  viewport: HTMLElement | RefObject<HTMLElement | null> | null,
  revealKey?: string
) {
  useLayoutEffect(() => {
    if (!viewport || revealKey === undefined) return;
    revealCurrentNavLink('current' in viewport ? viewport.current : viewport);
  }, [viewport, revealKey]);
}
