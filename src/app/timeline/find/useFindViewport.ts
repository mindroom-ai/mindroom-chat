import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import type { TimelineFindOccurrence } from './timelineFindIndex';
import type { FindRevealRequest } from './timelineFindReveal';
import {
  clearPaneFindHighlights,
  collectPaneFindRanges,
  scrollActiveRangeIntoView,
  setPaneFindHighlights,
} from './timelineFindHighlights';

export function useFindViewport({
  paneId,
  inputRef,
  scrollRef,
  searching,
  query,
  active,
  revealRequest,
  scrollToEvent,
}: {
  paneId: string;
  inputRef: RefObject<HTMLInputElement | null>;
  scrollRef: RefObject<HTMLElement | null>;
  searching: boolean;
  query: string;
  active: TimelineFindOccurrence | undefined;
  revealRequest: FindRevealRequest | undefined;
  scrollToEvent: (eventId: string) => boolean;
}) {
  const [settledNonce, setSettledNonce] = useState(0);
  const settled = !revealRequest || revealRequest.nonce === settledNonce;
  const activeRef = useLatestRef(active);
  const scrollToEventRef = useLatestRef(scrollToEvent);
  const scheduleReconcile = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!searching || !root) return undefined;
    let frame = 0;
    let follow = revealRequest && !settled;
    let frames = 0;
    let stableFrames = 0;
    let previousTop: number | undefined;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(reconcile);
    };
    const reconcile = () => {
      frame = 0;
      const { all, activeRange } = collectPaneFindRanges(root, query, activeRef.current);
      setPaneFindHighlights(paneId, all, activeRange);
      if (!follow || !revealRequest) return;
      frames += 1;
      // Let the virtualizer and far-row jump finish aligning the row before moving to a line.
      const top = activeRange?.getClientRects?.()[0]?.top;
      stableFrames =
        top !== undefined && previousTop !== undefined && Math.abs(top - previousTop) < 1
          ? stableFrames + 1
          : 0;
      previousTop = top;
      if (stableFrames >= 5 || frames >= 60) {
        const barRect = inputRef.current?.closest('[role="search"]')?.getBoundingClientRect();
        const viewportTop = root.getBoundingClientRect().top;
        scrollActiveRangeIntoView(
          activeRange,
          root,
          barRect ? Math.max(12, barRect.bottom - viewportTop + 12) : undefined
        );
        follow = false;
        setSettledNonce(revealRequest.nonce);
      } else schedule();
    };
    if (follow && revealRequest) scrollToEventRef.current(revealRequest.eventId);
    const observer = new MutationObserver(schedule);
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['open', 'data-expanded', 'style'],
    });
    root.addEventListener('scroll', schedule, { passive: true });
    scheduleReconcile.current = schedule;
    schedule();
    return () => {
      scheduleReconcile.current = undefined;
      observer.disconnect();
      root.removeEventListener('scroll', schedule);
      cancelAnimationFrame(frame);
      clearPaneFindHighlights(paneId);
      root
        .querySelectorAll('[data-find-active-row]')
        .forEach((row) => row.removeAttribute('data-find-active-row'));
    };
  }, [
    activeRef,
    inputRef,
    paneId,
    query,
    revealRequest,
    scrollRef,
    scrollToEventRef,
    searching,
    settled,
  ]);
  useLayoutEffect(() => {
    scheduleReconcile.current?.();
  });
  return settled;
}
