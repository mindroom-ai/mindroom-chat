import { MatrixEventEvent, RoomEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { useCallback, useEffect, useRef } from 'react';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { createSessionId } from '../../matrix/session/sessions';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import {
  getRoomStandaloneRoots,
  hydrateCachedStandaloneRootsForRoom,
  loadMoreRoomStandaloneRoots,
  loadRoomStandaloneRoots,
  reconcileRoomStandaloneRootEvent,
  roomStandaloneRootsHasMore,
  roomStandaloneRootsIsSettled,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';

export const useRoomStandaloneRoots = (room: Room, enabled: boolean) => {
  const mx = useMatrixClient();
  const engine = useOptionalSyncEngine();
  const [, update] = useForceUpdate();
  const run = useRef<Parameters<typeof loadRoomStandaloneRoots>[0]>(undefined);
  useEffect(() => {
    if (!enabled) return undefined;
    const controller = new AbortController();
    const options = {
      room, mx, signal: controller.signal, offline: engine?.offline,
      sessionId: engine?.sessionId ?? createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId()),
      captureLease: () => engine?.persist.forRoom(room).isCurrent ?? (() => true),
    };
    run.current = options;
    const load = () => { if (!options.signal.aborted) void loadRoomStandaloneRoots(options); };
    const onRecovery = () => { void hydrateCachedStandaloneRootsForRoom(options, true).then(load).catch(() => undefined); };
    const reconcile = (event: MatrixEvent) => { reconcileRoomStandaloneRootEvent(room, event); };
    const cleanup = [
      subscribeRoomStandaloneRoots(room, update),
      engine?.subscribeRoomRecovery?.(room.roomId, onRecovery),
      engine?.offline?.subscribe(room.roomId, load),
    ];
    room.on(RoomEvent.Timeline, reconcile);
    room.on(RoomEvent.Redaction, reconcile);
    mx.on(MatrixEventEvent.Decrypted, reconcile);
    room.getLiveTimeline().getEvents().forEach(reconcile);
    // The second call can resume a page handed off by the preceding mount's cancelled scan.
    void loadRoomStandaloneRoots(options).then(load);
    return () => {
      run.current = undefined;
      controller.abort();
      cleanup.forEach((stop) => stop?.());
      room.removeListener(RoomEvent.Timeline, reconcile);
      room.removeListener(RoomEvent.Redaction, reconcile);
      mx.removeListener(MatrixEventEvent.Decrypted, reconcile);
    };
  }, [enabled, engine, room, mx, update]);
  const settled = roomStandaloneRootsIsSettled(room);
  const loadMore = useCallback(async () => {
    if (run.current && roomStandaloneRootsHasMore(room)) await loadMoreRoomStandaloneRoots(run.current);
  }, [room]);
  return {
    standaloneRoots: getRoomStandaloneRoots(room),
    loading: enabled && !settled,
    settled,
    hasMore: roomStandaloneRootsHasMore(room),
    loadMore,
  };
};
