import { MatrixEventEvent, RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { ThreadEvent, type Thread } from 'matrix-js-sdk/lib/models/thread';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { listenRoomThreadListChanges } from '../../event-store/threads/roomThreadList';
import { createSessionId } from '../../matrix/session/sessions';
import {
  adoptDeletedThreadStandaloneRoot,
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  loadRoomStandaloneRoots,
  reconcileRoomStandaloneRootEvent,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';

export const useRoomStandaloneRoots = (room: Room, enabled: boolean) => {
  const mx = room.client;
  const engine = useOptionalSyncEngine();
  const subscribe = useCallback(
    (notify: () => void) =>
      enabled ? subscribeRoomStandaloneRoots(room, notify) : () => undefined,
    [enabled, room]
  );
  const readRoots = useCallback(() => getRoomStandaloneRoots(room), [room]);
  const readStatus = useCallback(() => getRoomStandaloneRootsStatus(room), [room]);
  const standaloneRoots = useSyncExternalStore(subscribe, readRoots, readRoots);
  const status = useSyncExternalStore(subscribe, readStatus, readStatus);
  const run = useRef<Parameters<typeof loadRoomStandaloneRoots>[0]>(undefined);
  useEffect(() => {
    if (!enabled || !mx) return undefined;
    const controller = new AbortController();
    const options = {
      room,
      signal: controller.signal,
      offline: engine?.offline,
      sessionId: engine?.sessionId ?? createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId()),
    };
    run.current = options;
    const wake = () => {
      void loadRoomStandaloneRoots(options);
    };
    const reconcile = (event: MatrixEvent) => {
      reconcileRoomStandaloneRootEvent(room, event);
    };
    const onTimeline = (event: MatrixEvent) => {
      if (!engine) reconcile(event);
      if (getRoomStandaloneRootsStatus(room) === 'loading') wake();
    };
    const adopt = (thread: Thread) => adoptDeletedThreadStandaloneRoot(room, thread.rootEvent);
    const cleanup = [
      listenRoomThreadListChanges(room, (id) => {
        if (id) reconcileRoomStandaloneRootEvent(room, id);
      }),
      subscribeRoomStandaloneRoots(room, (invalidated) => {
        if (invalidated) wake();
      }),
      engine?.offline?.subscribe?.(room.roomId, wake),
    ];
    room.on(RoomEvent.Timeline, onTimeline);
    room.on(ThreadEvent.Delete, adopt);
    if (!engine) {
      room.on(RoomEvent.Redaction, reconcile);
      mx.on(MatrixEventEvent.Decrypted, reconcile);
    }
    window.addEventListener('online', wake);
    wake();
    return () => {
      run.current = undefined;
      controller.abort();
      cleanup.forEach((stop) => stop?.());
      room.removeListener(RoomEvent.Timeline, onTimeline);
      room.removeListener(ThreadEvent.Delete, adopt);
      if (!engine) {
        room.removeListener(RoomEvent.Redaction, reconcile);
        mx.removeListener(MatrixEventEvent.Decrypted, reconcile);
      }
      window.removeEventListener('online', wake);
    };
  }, [enabled, engine, room, mx]);
  const loadMore = useCallback(async () => {
    const currentStatus = getRoomStandaloneRootsStatus(room);
    if (run.current && (currentStatus === 'partial' || currentStatus === 'error'))
      await loadRoomStandaloneRoots(run.current, true);
  }, [room]);
  return {
    standaloneRoots,
    loading: enabled && status === 'loading',
    settled: status !== 'loading',
    hasMore: status === 'partial' || status === 'error',
    loadMore,
  };
};
