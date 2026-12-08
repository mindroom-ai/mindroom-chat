import { useMemo, type RefObject } from 'react';
import type { ThreadBackPaginationController } from './threadBackPaginationController';
import type { ThreadPrependViewportPort } from '../threads/open/threadSessionTypes';
import { waitForScrollQuiescence } from './scrollQuiescence';

/**
 * Backward requests hand the reader over from the opening pin and commit at
 * scroll rest. Capture the reading position after momentum ends, before the page commits.
 */
export const useThreadPrependViewport = ({
  controller,
  scrollRef,
  onBegin,
  beforePrepend,
}: {
  controller: ThreadBackPaginationController;
  scrollRef: RefObject<HTMLDivElement | null>;
  onBegin?: () => void;
  beforePrepend?: () => void;
}): ThreadPrependViewportPort =>
  useMemo(
    () => ({
      begin: (request) => {
        const started = controller.begin(request);
        if (started) onBegin?.();
        return started;
      },
      waitForQuiescence: async (request) => {
        if (!controller.owns(request)) return;
        await waitForScrollQuiescence(scrollRef.current);
        if (controller.owns(request)) beforePrepend?.();
      },
      finish: (request) => controller.finish(request),
    }),
    [beforePrepend, controller, onBegin, scrollRef]
  );
