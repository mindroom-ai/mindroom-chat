import { MatrixEventEvent, RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { listenRoomThreadListChanges } from '../../event-store/threads/roomThreadList';
import { createSessionId } from '../../matrix/session/sessions';
import {
  getRoomStandaloneRoots,
  reconcileStandaloneThreadPromotion,
  hydrateCachedStandaloneRootsForRoom,
  loadMoreRoomStandaloneRoots,
  loadRoomStandaloneRoots,
  reconcileRoomStandaloneRootEvent,
  roomStandaloneRootsHasMore,
  roomStandaloneRootsIsSettled,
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
  const readStatus = useCallback(
    () =>
      roomStandaloneRootsIsSettled(room)
        ? roomStandaloneRootsHasMore(room)
          ? 'partial'
          : 'complete'
        : 'loading',
    [room]
  );
  const standaloneRoots = useSyncExternalStore(subscribe, readRoots, readRoots);
  const status = useSyncExternalStore(subscribe, readStatus, readStatus);
  const run = useRef<Parameters<typeof loadRoomStandaloneRoots>[0]>(undefined);
  useEffect(() => {
    if (!enabled || !mx) return undefined;
    const controller = new AbortController();
    const options = {
      room,
      mx,
      signal: controller.signal,
      offline: engine?.offline,
      sessionId: engine?.sessionId ?? createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId()),
      recoveryVersion: () => engine?.getRoomRecoveryVersion?.(room.roomId) ?? 0,
      captureLease: () => engine?.persist.forRoom(room).isCurrent ?? (() => true),
    };
    run.current = options;
    const load = () => {
      if (!options.signal.aborted) void loadRoomStandaloneRoots(options);
    };
    const wake = () => {
      void loadRoomStandaloneRoots(options)
        .then(load)
        .catch(() => undefined);
    };
    const onRecovery = (events?: readonly MatrixEvent[]) => {
      void hydrateCachedStandaloneRootsForRoom(options, events ?? true)
        .then(load)
        .catch(() => undefined);
    };
    const reconcile = (event: MatrixEvent) => {
      reconcileRoomStandaloneRootEvent(room, event);
    };
    const cleanup = [
      listenRoomThreadListChanges(room, (id) => reconcileStandaloneThreadPromotion(room, id)),
      engine?.subscribeRoomRecovery?.(room.roomId, onRecovery),
      engine?.offline?.subscribe?.(room.roomId, wake),
    ];
    room.on(RoomEvent.Timeline, reconcile);
    room.on(RoomEvent.Redaction, reconcile);
    mx.on(MatrixEventEvent.Decrypted, reconcile);
    room.getLiveTimeline().getEvents().forEach(reconcile);
    // The second call can resume a page handed off by the preceding mount's cancelled scan.
    wake();
    return () => {
      run.current = undefined;
      controller.abort();
      cleanup.forEach((stop) => stop?.());
      room.removeListener(RoomEvent.Timeline, reconcile);
      room.removeListener(RoomEvent.Redaction, reconcile);
      mx.removeListener(MatrixEventEvent.Decrypted, reconcile);
    };
  }, [enabled, engine, room, mx]);
  const loadMore = useCallback(async () => {
    if (run.current && roomStandaloneRootsHasMore(room))
      await loadMoreRoomStandaloneRoots(run.current);
  }, [room]);
  return {
    standaloneRoots,
    loading: enabled && status === 'loading',
    settled: status !== 'loading',
    hasMore: status === 'partial',
    loadMore,
  };
};
