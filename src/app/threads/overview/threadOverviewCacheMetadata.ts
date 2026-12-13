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
import { mergeThreadSources } from '../../event-store/threads/threadRevision';

type HistoryRows = ReadonlyMap<string, ThreadHistory>;
export type ThreadOverviewCachedMetadataUpdate = ThreadHistory & { rootId: string };

export type ThreadOverviewCachedMetadataController = {
  rows: HistoryRows;
  trustVersion: number;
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
  rows: HistoryRows;
};

/**
 * Each room's latest snapshot under its current trust rules. Opening a thread unmounts the room's
 * list, and the cache is read again only some time after it mounts on the way back; until then
 * the cards sorted without what the cache had added, and traded places once it was read.
 */
const roomSnapshots = new WeakMap<Room, RoomSnapshot>();

const retainedRoomSnapshot = (room: Room, trustVersion: number): RoomSnapshot | undefined => {
  const kept = roomSnapshots.get(room);
  return kept?.trustVersion === trustVersion ? kept : undefined;
};

const snapshotOf = (room: Room, trustVersion: number): RoomSnapshot =>
  retainedRoomSnapshot(room, trustVersion) ?? {
    room,
    trustVersion,
    rows: new Map(),
  };

export const useThreadOverviewCachedMetadata = (
  room: Room
): ThreadOverviewCachedMetadataController => {
  const trustVersion = useAgentTrustVersion(room.roomId);
  const [entry, setEntry] = useState(() => snapshotOf(room, trustVersion));
  let current = entry;
  if (entry.room !== room || entry.trustVersion !== trustVersion) {
    // Do not render old fallbacks while the new version's cache reads are pending.
    current = snapshotOf(room, trustVersion);
    setEntry(current);
  }
  const { rows } = current;
  const compactRootPreviewAttemptCountsRef = useRef(new Map<string, number>());
  const inheritedRootIdsRef = useRef(new Set<string>());
  const connected = useRef<Pick<RoomSnapshot, 'room' | 'trustVersion'>>(undefined);
  useLayoutEffect(() => {
    if (connected.current?.room !== room || connected.current.trustVersion !== trustVersion) {
      compactRootPreviewAttemptCountsRef.current = new Map();
      connected.current = { room, trustVersion };
    }
    // Activity reconnects before hydration's passive effects. Recheck the cache as on a remount.
    const kept = retainedRoomSnapshot(room, trustVersion);
    inheritedRootIdsRef.current = new Set(kept?.rows.keys());
  }, [room, trustVersion]);
  const published = useRef<RoomSnapshot>(undefined);
  useLayoutEffect(() => {
    // Reconnecting the same snapshot must not overwrite another mount's newer cache reads.
    if (published.current === current || getAgentTrustVersion(room.roomId) !== current.trustVersion)
      return;
    roomSnapshots.set(room, current);
    published.current = current;
  }, [room, current]);

  const applyUpdates = useCallback(
    (updates: ThreadOverviewCachedMetadataUpdate[]) => {
      // Async work can finish after trust changes but before React cleans up the old effect.
      if (getAgentTrustVersion(room.roomId) !== trustVersion) return;
      setEntry((previous) => {
        if (previous.room !== room || previous.trustVersion !== trustVersion) return previous;
        const next = applyThreadOverviewCachedMetadataUpdates(room, previous.rows, updates);
        return next === previous.rows ? previous : { ...previous, rows: next };
      });
    },
    [room, trustVersion]
  );

  return useMemo(
    () => ({
      rows,
      trustVersion,
      compactRootPreviewAttemptCountsRef,
      inheritedRootIdsRef,
      applyUpdates,
    }),
    [applyUpdates, rows, trustVersion]
  );
};
