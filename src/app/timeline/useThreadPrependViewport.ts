import { useMemo, type RefObject } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import type { BottomFollowOwner } from './bottomFollowOwner';
import type { ThreadBackPaginationController } from './threadBackPaginationController';
import type { ThreadPrependViewportPort } from '../threads/open/threadSessionTypes';
import { waitForScrollQuiescence } from './scrollQuiescence';

/**
 * Backward requests hand the reader over from the opening pin and commit at
 * scroll rest. Upstream TanStack Virtual anchoring keeps the reader's rows in
 * place for every page that lands above them, so requests no longer capture an anchor.
 */
export const useThreadPrependViewport = ({
  controller,
  scrollRef,
  bottomFollow,
  virtualizer,
}: {
  controller: ThreadBackPaginationController;
  scrollRef: RefObject<HTMLDivElement | null>;
  bottomFollow: BottomFollowOwner;
  virtualizer: Pick<Virtualizer<HTMLDivElement, Element>, 'cancelScroll'>;
}): ThreadPrependViewportPort =>
  useMemo(
    () => ({
      begin: (request) => {
        if (!controller.begin(request)) return false;
        bottomFollow.disarm();
        virtualizer.cancelScroll();
        return true;
      },
      waitForQuiescence: async (request) => {
        if (controller.owns(request)) await waitForScrollQuiescence(scrollRef.current);
      },
      finish: (request) => controller.finish(request),
    }),
    [bottomFollow, controller, scrollRef, virtualizer]
  );
