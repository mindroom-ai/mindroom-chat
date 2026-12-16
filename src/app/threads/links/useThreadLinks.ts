import { useEffect, useSyncExternalStore } from 'react';
import { ClientEvent, SyncState, type Room } from 'matrix-js-sdk';
import { discoverThreadLinks } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

export function useThreadLinks(room: Room, threadId: string, discover = false) {
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  useSyncExternalStore(index.subscribe, index.getRevision);
  useEffect(() => {
    if (!discover) return undefined;
    let controller = new AbortController();
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state !== SyncState.Syncing || previous === SyncState.Syncing) return;
      controller.abort();
      controller = new AbortController();
      void discoverThreadLinks(mx, room, threadId, controller.signal);
    };
    void discoverThreadLinks(mx, room, threadId, controller.signal);
    mx.on(ClientEvent.Sync, onSync);
    return () => {
      mx.removeListener(ClientEvent.Sync, onSync);
      controller.abort();
    };
  }, [discover, mx, room, threadId]);
  return index.connections({ roomId: room.roomId, threadId });
}
