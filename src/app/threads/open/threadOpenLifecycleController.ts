import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { ThreadOpenRuntime, ThreadSession } from './threadSessionTypes';

/** Open the mounted thread before focus consumers, independently of snapshot updates. */
export const useThreadOpenLifecycleController = ({
  session: { snapshot, commands, targets },
  runtime,
  rowIndexes,
  deferWork,
}: {
  session: ThreadSession;
  runtime: ThreadOpenRuntime;
  rowIndexes?: RefObject<ReadonlyMap<string, number>>;
  deferWork?: boolean;
}) => {
  const { roomId, threadId, eventId } = snapshot.route;
  const focusedRoot = useRef(false);
  // Establish the opening paint hold before any incomplete rows can show. On a click,
  // startOpen leaves SDK/cache work for after the first frame.
  useLayoutEffect(() => {
    focusedRoot.current = false;
    return commands.startOpen(
      runtime,
      deferWork ?? (typeof window !== 'undefined' && window.event?.type === 'click')
    );
  }, [commands, runtime, roomId, threadId, eventId, deferWork]);

  // The SDK can know a listed root before the renderer publishes it. Check after the row
  // index is committed so the viewport's bounded retries only handle virtualization.
  useLayoutEffect(() => {
    if (eventId !== threadId || focusedRoot.current || !rowIndexes?.current.has(threadId)) return;
    focusedRoot.current = true;
    targets.queue({ threadId, eventId, highlight: true });
  });
};
