import { useLayoutEffect, type RefObject } from 'react';

export function revealCurrentNavLink(
  viewport: HTMLElement | null,
  block: ScrollLogicalPosition = 'nearest'
): boolean {
  const link = viewport?.querySelector('a[aria-current="page"]');
  // PageScroll sets scroll padding to the sticky chrome's height.
  link?.scrollIntoView?.({ block });
  return !!link;
}

/** Reveal the mounted current row once for a navigation, after the list restores its offset. */
export function useRevealCurrentNavLink(
  viewport: HTMLElement | RefObject<HTMLElement | null> | null,
  revealKey?: string,
  block?: ScrollLogicalPosition
) {
  useLayoutEffect(() => {
    if (!viewport || revealKey === undefined) return;
    revealCurrentNavLink('current' in viewport ? viewport.current : viewport, block);
  }, [viewport, revealKey, block]);
}
