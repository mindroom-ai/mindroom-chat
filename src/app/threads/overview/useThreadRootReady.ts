import { useCallback, useSyncExternalStore } from 'react';
import { RoomEvent, type MatrixEvent, type Room, type RoomEventHandlerMap } from 'matrix-js-sdk';
import { ThreadEvent, type Thread } from 'matrix-js-sdk/lib/models/thread';
import { getResolvableThreadRootEvent } from '../../event-store/threads/threadResolvableRoot';

// Tag actions need a root, not a new thread projection. Share SDK listeners for the
// mounted cards in this room and notify only subscribers of the affected root.
const observers = new WeakMap<Room, ReturnType<typeof observeRoots>>();

export const hasWaitingThreadCard = (room: Room, id: string): boolean =>
  !!observers.get(room)?.roots.has(id) && !getResolvableThreadRootEvent(room, id);

function observeRoots(room: Room) {
  const roots = new Map<string, Set<() => void>>();
  const notify = (id?: string) => {
    if (id) roots.get(id)?.forEach((change) => change());
  };
  const onEvent = (event: MatrixEvent) => notify(event.getId());
  const onLocalEcho: RoomEventHandlerMap[RoomEvent.LocalEchoUpdated] = (event, _room, oldId) => {
    if (oldId !== event.getId()) notify(oldId);
    onEvent(event);
  };
  const onRedaction = (event: MatrixEvent) => notify(event.getAssociatedId());
  const onKnown = (_room: Room, ids: readonly string[]) => ids.forEach(notify);
  const onThread = (thread: Thread) => notify(thread.id);
  const onReset: RoomEventHandlerMap[RoomEvent.TimelineReset] = (_room, timeline) => {
    if (timeline.thread) notify(timeline.thread.id);
    else roots.forEach((_, id) => notify(id));
  };
  room.on(RoomEvent.Timeline, onEvent);
  room.on(RoomEvent.TimelineReset, onReset);
  room.on(RoomEvent.KnownEventsChanged, onKnown);
  room.on(RoomEvent.LocalEchoUpdated, onLocalEcho);
  room.on(RoomEvent.Redaction, onRedaction);
  room.on(RoomEvent.RedactionCancelled, onRedaction);
  room.on(ThreadEvent.New, onThread);
  room.on(ThreadEvent.Update, onThread);
  room.on(ThreadEvent.Delete, onThread);
  return {
    roots,
    stop: () => {
      room.removeListener(RoomEvent.Timeline, onEvent);
      room.removeListener(RoomEvent.TimelineReset, onReset);
      room.removeListener(RoomEvent.KnownEventsChanged, onKnown);
      room.removeListener(RoomEvent.LocalEchoUpdated, onLocalEcho);
      room.removeListener(RoomEvent.Redaction, onRedaction);
      room.removeListener(RoomEvent.RedactionCancelled, onRedaction);
      room.removeListener(ThreadEvent.New, onThread);
      room.removeListener(ThreadEvent.Update, onThread);
      room.removeListener(ThreadEvent.Delete, onThread);
    },
  };
}

export function useThreadRootReady(room: Room, rootId?: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!rootId || typeof room.on !== 'function' || typeof room.removeListener !== 'function')
        return () => {};
      const observer = observers.get(room) ?? observeRoots(room);
      observers.set(room, observer);
      const listeners = observer.roots.get(rootId) ?? new Set();
      listeners.add(listener);
      observer.roots.set(rootId, listeners);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) observer.roots.delete(rootId);
        if (!observer.roots.size) {
          observer.stop();
          observers.delete(room);
        }
      };
    },
    [room, rootId]
  );
  const snapshot = useCallback(
    () =>
      !!rootId &&
      typeof room.getThread === 'function' &&
      typeof room.findEventById === 'function' &&
      !!getResolvableThreadRootEvent(room, rootId),
    [room, rootId]
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
