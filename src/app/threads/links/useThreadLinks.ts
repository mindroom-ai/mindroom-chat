import { useEffect, useSyncExternalStore } from 'react';
import type { Room } from 'matrix-js-sdk';
import { discoverThreadLinks } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

export function useThreadLinks(room: Room, threadId: string, discover = false) {
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  useSyncExternalStore(index.subscribe, index.getRevision);
  const gapRevision = index.getGapRevision();
  useEffect(() => {
    if (!discover) return undefined;
    const controller = new AbortController();
    void discoverThreadLinks(mx, room, threadId, controller.signal);
    return () => controller.abort();
  }, [discover, gapRevision, mx, room, threadId]);
  return index.connections({ roomId: room.roomId, threadId });
}
