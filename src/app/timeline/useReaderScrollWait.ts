import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';
import { isAtLatestEdge } from '../event-store/timeline/timelineScrollUtils';
import { requestBottomPin, type ScrollToBottomState } from './bottomFollowOwner';
import { waitForScrollQuiescence, wheelCanScroll } from './scrollQuiescence';

type ReaderScrollWait = {
  rest: Promise<void>;
  preserveLiveEnd: () => void;
};

export type GetReaderScrollWait = () => ReaderScrollWait | undefined;

/** One quiet-window wait per scroller. A programmatic scroll cannot start it. */
export function useReaderScrollWait(
  scroller: HTMLElement | null,
  {
    atLiveEndRef,
    latestAtTopRef,
    scrollToBottomRef,
  }: {
    atLiveEndRef: RefObject<boolean>;
    latestAtTopRef: RefObject<boolean>;
    scrollToBottomRef: RefObject<ScrollToBottomState>;
  }
): GetReaderScrollWait {
  const pending = useRef<ReaderScrollWait>(undefined);
  useLayoutEffect(() => {
    if (!scroller) return;
    // A held reply may have arrived above the edge. Recheck just before its growth is revealed,
    // and let the existing follow owner handle it like a live edit if the reader has reached it.
    const preserveLiveEnd = () => {
      if (
        scroller.isConnected &&
        atLiveEndRef.current &&
        isAtLatestEdge(scroller, latestAtTopRef.current)
      ) {
        requestBottomPin(scrollToBottomRef, false, { followGrowth: true });
      }
    };
    const start = (initialWheel = false) => {
      if (pending.current) return;
      const rest = waitForScrollQuiescence(scroller, { maxWaitMs: Infinity, initialWheel });
      const wait = { rest, preserveLiveEnd };
      pending.current = wait;
      void rest.then(() => {
        if (pending.current === wait) pending.current = undefined;
      });
    };
    const onWheel = (event: WheelEvent) => {
      if (!pending.current && wheelCanScroll(scroller, event)) start(true);
    };
    scroller.addEventListener('wheel', onWheel, { passive: true, capture: true });
    // A touchmove can precede the first native scroll report. A pan confined to a descendant
    // may also start this wait, but it settles when the touch ends without a timeline scrollend.
    const onTouchMove = () => start();
    scroller.addEventListener('touchmove', onTouchMove, { passive: true, capture: true });
    return () => {
      scroller.removeEventListener('wheel', onWheel, true);
      scroller.removeEventListener('touchmove', onTouchMove, true);
      pending.current = undefined;
    };
  }, [scroller, atLiveEndRef, latestAtTopRef, scrollToBottomRef]);
  return useCallback(() => pending.current, []);
}
