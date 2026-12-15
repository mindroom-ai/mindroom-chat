import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import {
  primeThreadLinks,
  recordThreadLinkHistory,
} from '../../event-store/thread-links/threadLinkHistory';
import type { ThreadEndpoint } from '../../event-store/thread-links/threadLinkEvidence';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';

export function ThreadLinkIndexFeature() {
  const mx = useMatrixClient();
  const engine = useOptionalSyncEngine();
  useEffect(() => recordThreadLinkHistory(mx, engine), [mx, engine]);
  return null;
}

export function useThreadLinks(room: Room, threadId: string | undefined, prime = false) {
  const mx = useMatrixClient();
  const engine = useOptionalSyncEngine();
  const index = threadLinkIndex(mx);
  useEffect(() => {
    if (!prime || !threadId) return undefined;
    const controller = new AbortController();
    primeThreadLinks(mx, room, threadId, controller.signal, engine?.sessionId);
    return () => controller.abort();
  }, [mx, room, threadId, prime, engine]);
  const snapshot = useCallback(
    () => index.connections({ roomId: room.roomId, threadId: threadId ?? '' }),
    [index, room, threadId]
  );
  return useSyncExternalStore(index.subscribe, snapshot);
}

/** Revalidate the exact jump before dismissing any controls and navigating. */
export function useLinkedThreadJump(beforeJump?: () => void) {
  const index = threadLinkIndex(useMatrixClient());
  const { navigateRoomThread } = useRoomNavigate();
  return (other: ThreadEndpoint, eventId: string) => {
    if (!index.locate(other.roomId, eventId, other.threadId)) return;
    beforeJump?.();
    navigateRoomThread(other.roomId, other.threadId, eventId, { preserveOverviewOrigin: true });
  };
}
