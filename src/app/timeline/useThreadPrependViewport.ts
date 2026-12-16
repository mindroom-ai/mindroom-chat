import { useMemo, type RefObject } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { BottomFollowOwner } from './bottomFollowOwner';
import type { ThreadPrependViewportPort } from '../threads/open/threadSessionTypes';
import { waitForScrollQuiescence } from './scrollQuiescence';

/**
 * Backward requests hand the reader over from the opening pin and commit at
 * scroll rest. Upstream TanStack Virtual anchoring keeps the reader's rows in
 * place for every page that lands above them, so requests no longer capture an anchor.
 */
export const useThreadPrependViewport = ({
  scrollRef,
  bottomFollow,
  virtualizer,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  bottomFollow: BottomFollowOwner;
  virtualizer: Pick<Virtualizer<HTMLDivElement, Element>, 'cancelScroll'>;
}): ThreadPrependViewportPort =>
  useMemo(
    () => ({
      onAccepted: () => {
        bottomFollow.disarm();
        virtualizer.cancelScroll();
      },
      waitForQuiescence: () => waitForScrollQuiescence(scrollRef.current),
    }),
    [bottomFollow, scrollRef, virtualizer]
  );
