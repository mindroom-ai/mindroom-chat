import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { useOptionalSyncEngine } from '../../event-store/engine/engineContext';
import { primeThreadLinks } from '../../event-store/thread-links/threadLinkHistory';
import type { ThreadEndpoint } from '../../event-store/thread-links/threadLinkEvidence';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { getLocalizedLinkedThreadPreviewText } from '../../event-store/thread-links/linkedThreadPreview';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useThreadTitle } from '../fork/ThreadForkDivider';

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

export function useLinkedThreadTitle(room: Room, threadId: string, root: MatrixEvent | undefined) {
  const index = threadLinkIndex(useMatrixClient());
  return useThreadTitle(room, threadId, root, undefined, (t) =>
    root
      ? getLocalizedLinkedThreadPreviewText(index.currentContent(room.roomId, root), t)
      : undefined
  );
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
