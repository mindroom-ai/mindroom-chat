import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import type { Room } from 'matrix-js-sdk';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { getAgentTrustVersion } from '../../matrix/protocol/agentTrustStore';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import type { ThreadHistory } from '../../event-store/threads/threadRecord';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from '../../event-store/cache/eventRepository';
import { mergeThreadSources } from '../../event-store/threads/threadRevision';

type HistoryRows = ReadonlyMap<string, ThreadHistory>;
export type ThreadOverviewCachedMetadataUpdate = ThreadHistory & { rootId: string };

export type ThreadOverviewCachedMetadataController = {
  rows: HistoryRows;
  lease: ReturnType<typeof captureCacheStoreWriteLease>;
  isCurrent: () => boolean;
  /** A completed non-Compact miss can leave a zero count without publishing a row. */
  compactRootPreviewAttemptCountsRef: MutableRefObject<Map<string, number>>;
  /**
   * Threads carried over from an earlier mount or an Activity hide, until hydration re-reads them.
   * Cache writes while the list was disconnected went unheard.
   */
  inheritedRootIdsRef: MutableRefObject<Set<string>>;
  applyUpdates: (updates: ThreadOverviewCachedMetadataUpdate[]) => void;
};

export const applyThreadOverviewCachedMetadataUpdates = (
  room: Room,
  previous: HistoryRows,
  updates: ThreadOverviewCachedMetadataUpdate[]
): HistoryRows => {
  let rows: Map<string, ThreadHistory> | undefined;
  for (const update of updates) {
    const { rootId } = update;
    const current = (rows ?? previous).get(rootId);
    // A partial read cannot undo an earlier tombstone, even if its source arrives later.
    const removed = update.removed
      ? [...new Set([...(current?.removed ?? []), ...update.removed])]
      : current?.removed;
    const page = { removed };
    const next: ThreadHistory = {
      removed,
      root: mergeThreadSources(room, current?.root, update.root, page),
      reply: mergeThreadSources(room, current?.reply, update.reply, page),
      activity: Math.max(current?.activity ?? 0, update.activity ?? 0) || undefined,
      messageCount: Math.max(current?.messageCount ?? 0, update.messageCount ?? 0) || undefined,
      coverage: update.coverage ?? current?.coverage,
    };
    if (arePlainValuesEqual(current ?? {}, next)) continue;
    rows ??= new Map(previous);
    rows.set(rootId, next);
  }
  return rows ?? previous;
};

type RoomSnapshot = {
  room: Room;
  trustVersion: number;
  lease: ThreadOverviewCachedMetadataController['lease'];
  rows: HistoryRows;
};

/**
 * Each room's latest snapshot under its current trust rules. Opening a thread unmounts the room's
 * list, and the cache is read again only some time after it mounts on the way back; until then
 * the cards sorted without what the cache had added, and traded places once it was read.
 */
const roomSnapshots = new WeakMap<Room, RoomSnapshot>();

export const useThreadOverviewCachedMetadata = (
  room: Room,
  sessionId: string
): ThreadOverviewCachedMetadataController => {
  const trustVersion = useAgentTrustVersion(room.roomId);
  const matches = (snapshot?: RoomSnapshot): snapshot is RoomSnapshot =>
    snapshot?.room === room &&
    snapshot.trustVersion === trustVersion &&
    snapshot.lease.sessionId === sessionId &&
    isCacheStoreWriteLeaseCurrent(snapshot.lease);
  const snapshotOf = (): RoomSnapshot => {
    const kept = roomSnapshots.get(room);
    return matches(kept)
      ? kept
      : {
          room,
          trustVersion,
          lease: captureCacheStoreWriteLease(sessionId, room.roomId),
          rows: new Map(),
        };
  };
  const [entry, setEntry] = useState(snapshotOf);
  // A new lease cannot reuse revoked history, even for the same SDK room.
  const current = matches(entry) ? entry : snapshotOf();
  if (entry !== current) setEntry(current);
  const { rows, lease } = current;
  const isCurrent = useCallback(
    () =>
      isCacheStoreWriteLeaseCurrent(lease) && getAgentTrustVersion(room.roomId) === trustVersion,
    [lease, room, trustVersion]
  );
  const compactRootPreviewAttemptCountsRef = useRef(new Map<string, number>());
  const inheritedRootIdsRef = useRef(new Set<string>());
  const connected = useRef<typeof lease>(undefined);
  useLayoutEffect(() => {
    if (connected.current !== lease) {
      compactRootPreviewAttemptCountsRef.current = new Map();
      connected.current = lease;
    }
    // Activity reconnects before hydration's passive effects. Recheck the cache as on a remount.
    const kept = roomSnapshots.get(room);
    const inherited = new Set(kept?.lease === lease ? kept.rows.keys() : undefined);
    for (const rootId of compactRootPreviewAttemptCountsRef.current.keys()) inherited.add(rootId);
    inheritedRootIdsRef.current = inherited;
  }, [room, lease]);
  const published = useRef<RoomSnapshot>(undefined);
  useLayoutEffect(() => {
    // Reconnecting the same snapshot must not overwrite another mount's newer cache reads.
    if (published.current === current || !isCurrent()) return;
    roomSnapshots.set(room, current);
    published.current = current;
  }, [room, current, isCurrent]);

  const applyUpdates = useCallback(
    (updates: ThreadOverviewCachedMetadataUpdate[]) => {
      setEntry((previous) => {
        if (previous.lease !== lease || !isCurrent()) return previous;
        const next = applyThreadOverviewCachedMetadataUpdates(room, previous.rows, updates);
        return next === previous.rows ? previous : { ...previous, rows: next };
      });
    },
    [room, lease, isCurrent]
  );

  return useMemo(
    () => ({
      rows,
      lease,
      isCurrent,
      compactRootPreviewAttemptCountsRef,
      inheritedRootIdsRef,
      applyUpdates,
    }),
    [applyUpdates, rows, lease, isCurrent]
  );
};
