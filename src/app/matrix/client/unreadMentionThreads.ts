import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';

// Activity only lists loaded threads, but the server can count mentions in other threads.
// Register each one once so a stale highlight cannot bring back a deleted thread.
export const watchUnreadMentionThreads = (mx: MatrixClient): (() => void) => {
  const registered = new Set<string>();
  const onSync = (state: SyncState) => {
    if (state !== SyncState.Syncing) return;
    for (const room of mx.getRooms()) {
      if (room.getMyMembership() !== 'join') continue;
      const unread = room.serverThreadUnreadNotifications;
      for (const id in unread) {
        if ((unread[id]?.highlight_count ?? 0) <= 0 || registered.has(id) || room.getThread(id))
          continue;
        registered.add(id);
        room.createThread(id, undefined, [], false);
      }
    }
  };
  mx.on(ClientEvent.Sync, onSync);
  return () => {
    mx.off(ClientEvent.Sync, onSync);
  };
};
