import { useLayoutEffect } from 'react';
import type { ThreadOpenRuntime, ThreadRoute, ThreadSessionCommands } from './threadSessionTypes';

/** Open the mounted thread before focus consumers, independently of snapshot updates. */
export const useThreadOpenLifecycleController = ({
  route: { roomId, threadId, eventId, restoreOffset },
  commands,
  runtime,
}: {
  route: ThreadRoute;
  commands: ThreadSessionCommands;
  runtime: ThreadOpenRuntime;
}) => {
  // Establish the opening paint hold before any incomplete rows can show. On a click,
  // startOpen leaves SDK/cache work for after the first frame.
  useLayoutEffect(
    () =>
      commands.startOpen(runtime, typeof window !== 'undefined' && window.event?.type === 'click'),
    [commands, runtime, roomId, threadId, eventId, restoreOffset]
  );
};
