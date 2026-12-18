import { useEffect, useSyncExternalStore } from 'react';
import { ClientEvent, SyncState, type Room } from 'matrix-js-sdk';
import { resolveThreadLinks } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

export function useThreadLinks(room: Room, threadId: string, discover = false) {
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  useSyncExternalStore(index.subscribe, index.getRevision);
  const gapRevision = index.getGapRevision();
  const source = { roomId: room.roomId, threadId };
  const peerKey = discover ? JSON.stringify(index.peerCandidates(source)) : '';
  useEffect(() => {
    if (!discover) return undefined;
    let controller = new AbortController();
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (
        state !== SyncState.Syncing ||
        previous === SyncState.Syncing ||
        index.getGapRevision() !== gapRevision
      )
        return;
      controller.abort();
      controller = new AbortController();
      void resolveThreadLinks(mx, room, threadId, controller.signal);
    };
    // A gap during recovery and the return to live sync need only one history read.
    const state = mx.getSyncState();
    if (
      state !== SyncState.Error &&
      state !== SyncState.Reconnecting &&
      state !== SyncState.Catchup
    )
      void resolveThreadLinks(mx, room, threadId, controller.signal);
    mx.on(ClientEvent.Sync, onSync);
    return () => {
      mx.removeListener(ClientEvent.Sync, onSync);
      controller.abort();
    };
  }, [discover, gapRevision, index, mx, peerKey, room, threadId]);
  return index.connections(source);
}
