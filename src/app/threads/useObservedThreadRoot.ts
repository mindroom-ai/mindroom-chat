import { useEffect } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  ThreadEvent,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { useCachedThreadRoot } from '../event-store/sdk/cachedThreadRoots';
import { getThreadRootCandidate } from '../event-store/threads/threadUtils';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';

const ROOT_CHANGES = [
  MatrixEventEvent.Replaced,
  MatrixEventEvent.Decrypted,
  MatrixEventEvent.BeforeRedaction,
] as const;

/** Follow the room's root and thread, falling back to the local event cache. */
export function useObservedThreadRoot(room: Room, threadId: string, root?: MatrixEvent) {
  const thread = room.getThread(threadId);
  const knownRoot = getThreadRootCandidate(room, threadId, thread ?? null) ?? root;
  const [, refresh] = useForceUpdate();
  useEffect(() => {
    const onKnownEventsChanged = (_room: Room, ids: readonly string[]) => {
      if (ids.includes(threadId)) refresh();
    };
    const onThreadChanged = (changed: Thread) => {
      if (changed.id === threadId) refresh();
    };
    room.on(RoomEvent.KnownEventsChanged, onKnownEventsChanged);
    room.on(ThreadEvent.New, onThreadChanged);
    room.on(ThreadEvent.Update, onThreadChanged);
    if (!knownRoot && room.findEventById(threadId)) refresh();
    ROOT_CHANGES.forEach((change) => knownRoot?.on(change, refresh));
    return () => {
      room.removeListener(RoomEvent.KnownEventsChanged, onKnownEventsChanged);
      room.removeListener(ThreadEvent.New, onThreadChanged);
      room.removeListener(ThreadEvent.Update, onThreadChanged);
      ROOT_CHANGES.forEach((change) => knownRoot?.removeListener(change, refresh));
    };
  }, [knownRoot, room, threadId, refresh]);
  const cachedRoot = useCachedThreadRoot(room, threadId, knownRoot);
  return { thread, root: knownRoot ?? cachedRoot };
}
