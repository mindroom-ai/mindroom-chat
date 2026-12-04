import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import type { TimelineFindOccurrence } from './timelineFindIndex';
import type { FindRevealRequest } from '../../messages/findReveal';
import {
  clearPaneFindHighlights,
  collectPaneFindRanges,
  readActiveRangeRect,
  revealActiveRangeDetails,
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
  const settledRef = useLatestRef(settled);
  const activeRef = useLatestRef(active);
  const scrollToEventRef = useLatestRef(scrollToEvent);
  const invalidateRanges = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    if (!searching) return undefined;
    const root = scrollRef.current;
    return () => {
      clearPaneFindHighlights(paneId);
      root
        ?.querySelectorAll('[data-find-active-row]')
        .forEach((row) => row.removeAttribute('data-find-active-row'));
    };
  }, [paneId, scrollRef, searching]);
  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!searching || !root) return undefined;
    let frame = 0;
    let dirty = true;
    let activeRange: Range | null = null;
    let follow = revealRequest !== undefined && !settledRef.current;
    let frames = 0;
    let stableFrames = 0;
    let previousTop: number | undefined;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(reconcile);
    };
    const invalidate = () => {
      dirty = true;
      schedule();
    };
    const reconcile = () => {
      frame = 0;
      if (dirty) {
        dirty = false;
        const ranges = collectPaneFindRanges(root, query, activeRef.current);
        activeRange = ranges.activeRange;
        setPaneFindHighlights(paneId, ranges.all, activeRange);
        if (follow) revealActiveRangeDetails(activeRange);
      }
      if (!follow || !revealRequest) return;
      frames += 1;
      // Let the virtualizer and far-row jump finish aligning the row before moving to a line.
      const rect = readActiveRangeRect(activeRange);
      const top = rect && (rect.width || rect.height) ? rect.top : undefined;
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
    const observer = new MutationObserver(invalidate);
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-expanded', 'style'],
    });
    invalidateRanges.current = invalidate;
    schedule();
    return () => {
      invalidateRanges.current = undefined;
      observer.disconnect();
      cancelAnimationFrame(frame);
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
    settledRef,
  ]);
  useLayoutEffect(() => {
    invalidateRanges.current?.();
  }, [active?.eventId, active?.field, active?.occurrenceInField, active?.occurrenceInEvent]);
  return settled;
}
