import { useCallback, useLayoutEffect, useRef } from 'react';
import { waitForScrollQuiescence, wheelCanScroll } from './scrollQuiescence';

export type GetReaderScrollWait = () => Promise<void> | undefined;

/** One quiet-window wait per scroller. A programmatic scroll cannot start it. */
export function useReaderScrollWait(scroller: HTMLElement | null): GetReaderScrollWait {
  const pending = useRef<Promise<void>>(undefined);
  useLayoutEffect(() => {
    if (!scroller) return;
    const start = () => {
      if (pending.current) return;
      const rest = waitForScrollQuiescence(scroller, { maxWaitMs: Infinity });
      pending.current = rest;
      void rest.then(() => {
        if (pending.current === rest) pending.current = undefined;
      });
    };
    const onWheel = (event: WheelEvent) => {
      if (!pending.current && wheelCanScroll(scroller, event)) start();
    };
    scroller.addEventListener('wheel', onWheel, { passive: true, capture: true });
    scroller.addEventListener('touchmove', start, { passive: true, capture: true });
    return () => {
      scroller.removeEventListener('wheel', onWheel, true);
      scroller.removeEventListener('touchmove', start, true);
      pending.current = undefined;
    };
  }, [scroller]);
  return useCallback(() => pending.current, []);
}
