import { useEffect, useSyncExternalStore } from 'react';
import { ClientEvent, SyncState, type MatrixClient, type Room } from 'matrix-js-sdk';
import {
  HISTORY_WAIT_MS,
  readThreadLinkRoot,
  resolveThreadLinkPeers,
} from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';

function readOnSync(
  mx: MatrixClient,
  index: ReturnType<typeof threadLinkIndex>,
  gapRevision: number,
  read: (signal: AbortSignal) => Promise<void>
) {
  let controller: AbortController | undefined;
  const run = () => {
    if (index.getGapRevision() !== gapRevision) return;
    controller?.abort();
    controller = new AbortController();
    void read(controller.signal).catch(() => {
      // History can be unavailable without affecting live links.
    });
  };
  const onSync = (state: SyncState, previous: SyncState | null) => {
    if (state === SyncState.Syncing && previous !== SyncState.Syncing) run();
  };
  // A gap during recovery and the return to live sync need only one history read.
  const state = mx.getSyncState();
  if (state !== SyncState.Error && state !== SyncState.Reconnecting && state !== SyncState.Catchup)
    run();
  mx.on(ClientEvent.Sync, onSync);
  return () => {
    mx.removeListener(ClientEvent.Sync, onSync);
    controller?.abort();
  };
}

export function useThreadLinks(room: Room, threadId: string, discover = false) {
  const mx = useMatrixClient();
  const index = threadLinkIndex(mx);
  useSyncExternalStore(index.subscribe, index.getRevision);
  const gapRevision = index.getGapRevision();
  const source = { roomId: room.roomId, threadId };
  const peerKey = discover ? JSON.stringify(index.peerCandidates(source)) : '[]';
  useEffect(() => {
    if (!discover) return undefined;
    return readOnSync(mx, index, gapRevision, (signal) => {
      const deadline = abortDeadline(HISTORY_WAIT_MS, signal);
      return readThreadLinkRoot(mx, room, threadId, signal, deadline.signal, true).finally(
        deadline.stop
      );
    });
  }, [discover, gapRevision, index, mx, room, threadId]);
  useEffect(() => {
    if (!discover || peerKey === '[]') return undefined;
    return readOnSync(mx, index, gapRevision, (signal) =>
      resolveThreadLinkPeers(mx, room, threadId, signal)
    );
  }, [discover, gapRevision, index, mx, peerKey, room, threadId]);
  return index.connections(source);
}
