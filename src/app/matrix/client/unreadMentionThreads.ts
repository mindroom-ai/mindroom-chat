import { ClientEvent, SyncState, type MatrixClient, type Room } from 'matrix-js-sdk';

// Activity needs a registered thread, but a stale server highlight must not revive it on every sync.
export const watchUnreadMentionThreads = (mx: MatrixClient): (() => void) => {
  const attempts = new WeakMap<Room, Set<string>>();
  const onSync = (state: SyncState) => {
    if (state !== SyncState.Syncing) return;
    for (const room of mx.getRooms()) {
      if (room.getMyMembership() !== 'join') continue;
      const unread = room.serverThreadUnreadNotifications;
      let attempted = attempts.get(room);
      if (attempted) {
        for (const id of attempted) {
          if ((unread?.[id]?.highlight_count ?? 0) <= 0) attempted.delete(id);
        }
      }
      for (const id in unread) {
        if ((unread[id]?.highlight_count ?? 0) <= 0 || room.getThread(id) || attempted?.has(id))
          continue;
        if (!attempted) attempts.set(room, (attempted = new Set()));
        attempted.add(id);
        room.createThread(id, undefined, [], false);
      }
    }
  };
  mx.on(ClientEvent.Sync, onSync);
  return () => {
    mx.off(ClientEvent.Sync, onSync);
  };
};
