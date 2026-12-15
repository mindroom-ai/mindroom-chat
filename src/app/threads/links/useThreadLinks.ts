import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import {
  primeThreadLinks,
  recordThreadLinkHistory,
} from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

export function ThreadLinkIndexFeature() {
  const mx = useMatrixClient();
  const engine = useOptionalSyncEngine();
  useEffect(() => recordThreadLinkHistory(mx, engine), [mx, engine]);
  return null;
}

export function useThreadLinks(room: Room, threadId: string | undefined, prime = false) {
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  const sessionId = useOptionalSyncEngine()?.sessionId;
  useEffect(() => {
    if (!prime || !threadId || !sessionId) return undefined;
    const controller = new AbortController();
    primeThreadLinks(mx, room, threadId, sessionId, controller.signal);
    return () => controller.abort();
  }, [mx, room, threadId, prime, sessionId]);
  const snapshot = useCallback(
    () => index.connections({ roomId: room.roomId, threadId: threadId ?? '' }),
    [index, room, threadId]
  );
  return useSyncExternalStore(index.subscribe, snapshot);
}
