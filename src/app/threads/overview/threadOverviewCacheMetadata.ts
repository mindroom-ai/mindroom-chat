import type { MatrixEvent } from 'matrix-js-sdk';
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
import type { ThreadCacheCoverage } from '../../event-store/threads/types';
import { hasLikelyIncompleteStreamingBody } from '../../event-store/threads/threadEditBackfill';

export type ThreadOverviewCachedMetadataSnapshot = {
  compactRootBodyMap: Map<string, string>;
  compactRootSourceTsMap: Map<string, number>;
  lastActivityTsMap: Map<string, number>;
  latestReplyPreviewMap: Map<string, string>;
  latestReplyTsMap?: Map<string, number>;
  lastSenderIdMap: Map<string, string>;
  messageCountMap: Map<string, number>;
  submissionEventsMap?: Map<string, readonly MatrixEvent[]>;
  coverageMap: Map<string, ThreadCacheCoverage>;
};

export type ThreadOverviewCachedMetadataUpdate = {
  rootId: string;
  nextActivityTs?: number;
  nextPreview?: string;
  nextPreviewSourceTs?: number;
  nextReplyPreviewText?: string;
  nextReplyTs?: number;
  nextLastSenderId?: string;
  nextMessageCount?: number;
  /** Marked members and title notices used by the display-only submission count. */
  nextSubmissionEvents?: readonly MatrixEvent[];
  nextCacheCoverage?: ThreadCacheCoverage;
};

export type ApplyThreadOverviewCachedMetadataUpdatesOptions = {
  includeCompactRootBody: boolean;
};

export type ThreadOverviewCachedMetadataController = ThreadOverviewCachedMetadataSnapshot & {
  trustVersion: number;
  compactRootPreviewAttemptCountsRef: MutableRefObject<Map<string, number>>;
  /**
   * Threads carried over from an earlier mount or an Activity hide, until hydration re-reads them.
   * Cache writes while the list was disconnected went unheard.
   */
  inheritedRootIdsRef: MutableRefObject<Set<string>>;
  applyUpdate: (
    update: ThreadOverviewCachedMetadataUpdate | null | undefined,
    options?: ApplyThreadOverviewCachedMetadataUpdatesOptions
  ) => void;
  applyUpdates: (
    updates: ThreadOverviewCachedMetadataUpdate[],
    options: ApplyThreadOverviewCachedMetadataUpdatesOptions
  ) => void;
};

export const createEmptyThreadOverviewCachedMetadata =
  (): ThreadOverviewCachedMetadataSnapshot => ({
    compactRootBodyMap: new Map(),
    compactRootSourceTsMap: new Map(),
    lastActivityTsMap: new Map(),
    latestReplyPreviewMap: new Map(),
    latestReplyTsMap: new Map(),
    lastSenderIdMap: new Map(),
    messageCountMap: new Map(),
    submissionEventsMap: new Map(),
    coverageMap: new Map(),
  });

const updateMap = <K, V>(
  previous: Map<K, V>,
  entries: Array<{ key: K; value: V | undefined }>,
  removeIf?: (value: V) => boolean
): Map<K, V> => {
  let next: Map<K, V> | undefined;

  entries.forEach(({ key, value }) => {
    if (value === undefined) return;
    if (removeIf?.(value)) {
      if ((next ?? previous).has(key)) (next ??= new Map(previous)).delete(key);
    } else if (!Object.is((next ?? previous).get(key), value)) {
      (next ??= new Map(previous)).set(key, value);
    }
  });

  return next ?? previous;
};

export const applyThreadOverviewCachedMetadataUpdates = (
  previous: ThreadOverviewCachedMetadataSnapshot,
  updates: ThreadOverviewCachedMetadataUpdate[],
  { includeCompactRootBody }: ApplyThreadOverviewCachedMetadataUpdatesOptions
): ThreadOverviewCachedMetadataSnapshot => {
  if (updates.length === 0) return previous;

  const compactRootBodyMap = includeCompactRootBody
    ? updateMap(
        previous.compactRootBodyMap,
        updates.map(({ rootId, nextPreview }) => ({ key: rootId, value: nextPreview }))
      )
    : previous.compactRootBodyMap;
  const compactRootSourceTsMap = includeCompactRootBody
    ? updateMap(
        previous.compactRootSourceTsMap,
        updates.map(({ rootId, nextPreviewSourceTs }) => ({
          key: rootId,
          value: nextPreviewSourceTs,
        }))
      )
    : previous.compactRootSourceTsMap;
  const lastActivityTsMap = updateMap(
    previous.lastActivityTsMap,
    updates.map(({ rootId, nextActivityTs }) => ({ key: rootId, value: nextActivityTs }))
  );
  const latestReplyPreviewMap = updateMap(
    previous.latestReplyPreviewMap,
    updates.map(({ rootId, nextReplyPreviewText }) => ({
      key: rootId,
      value: nextReplyPreviewText,
    }))
  );
  const lastSenderIdMap = updateMap(
    previous.lastSenderIdMap,
    updates.map(({ rootId, nextLastSenderId }) => ({ key: rootId, value: nextLastSenderId }))
  );
  const latestReplyTsMap = updateMap(
    previous.latestReplyTsMap ?? new Map<string, number>(),
    updates.map(({ rootId, nextReplyTs }) => ({ key: rootId, value: nextReplyTs }))
  );
  const submissionEventsMap = updateMap(
    previous.submissionEventsMap ?? new Map<string, readonly MatrixEvent[]>(),
    updates.map(({ rootId, nextSubmissionEvents }) => ({
      key: rootId,
      value: nextSubmissionEvents,
    })),
    (events) => events.length === 0
  );
  const messageCountMap = updateMap(
    previous.messageCountMap,
    updates.map(({ rootId, nextMessageCount }) => ({ key: rootId, value: nextMessageCount }))
  );
  const coverageMap = updateMap(
    previous.coverageMap,
    updates.map(({ rootId, nextCacheCoverage }) => ({ key: rootId, value: nextCacheCoverage }))
  );

  if (
    compactRootBodyMap === previous.compactRootBodyMap &&
    compactRootSourceTsMap === previous.compactRootSourceTsMap &&
    lastActivityTsMap === previous.lastActivityTsMap &&
    latestReplyPreviewMap === previous.latestReplyPreviewMap &&
    latestReplyTsMap === previous.latestReplyTsMap &&
    lastSenderIdMap === previous.lastSenderIdMap &&
    messageCountMap === previous.messageCountMap &&
    submissionEventsMap === previous.submissionEventsMap &&
    coverageMap === previous.coverageMap
  ) {
    return previous;
  }

  return {
    compactRootBodyMap,
    compactRootSourceTsMap,
    lastActivityTsMap,
    latestReplyPreviewMap,
    latestReplyTsMap,
    lastSenderIdMap,
    messageCountMap,
    submissionEventsMap,
    coverageMap,
  };
};

export const mergeCompactThreadRootBodyMaps = (
  liveBodyMap: ReadonlyMap<string, string>,
  cachedBodyMap: ReadonlyMap<string, string>,
  liveSourceTsMap: ReadonlyMap<string, number> = new Map(),
  cachedSourceTsMap: ReadonlyMap<string, number> = new Map()
): Map<string, string> => {
  // Prefer a complete preview over a truncated streaming placeholder. When
  // both observations are complete, revision timestamps decide; unavailable
  // timestamps retain the SDK-first fallback instead of guessing freshness.
  const bodyMap = new Map(cachedBodyMap);
  liveBodyMap.forEach((value, key) => {
    const cachedValue = bodyMap.get(key);
    if (!cachedValue) {
      bodyMap.set(key, value);
      return;
    }

    const liveIncomplete = hasLikelyIncompleteStreamingBody(value);
    const cachedIncomplete = hasLikelyIncompleteStreamingBody(cachedValue);
    if (liveIncomplete !== cachedIncomplete) {
      bodyMap.set(key, liveIncomplete ? cachedValue : value);
      return;
    }

    const liveSourceTs = liveSourceTsMap.get(key);
    const cachedSourceTs = cachedSourceTsMap.get(key);
    bodyMap.set(
      key,
      cachedSourceTs !== undefined && liveSourceTs !== undefined && cachedSourceTs > liveSourceTs
        ? cachedValue
        : value
    );
  });
  return bodyMap;
};

type RoomSnapshot = {
  room: Room;
  trustVersion: number;
  snapshot: ThreadOverviewCachedMetadataSnapshot;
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
    snapshot: createEmptyThreadOverviewCachedMetadata(),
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
  const { snapshot } = current;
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
    inheritedRootIdsRef.current = new Set(kept?.snapshot.coverageMap.keys());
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
    (
      updates: ThreadOverviewCachedMetadataUpdate[],
      options: ApplyThreadOverviewCachedMetadataUpdatesOptions
    ) => {
      // Async work can finish after trust changes but before React cleans up the old effect.
      if (getAgentTrustVersion(room.roomId) !== trustVersion) return;
      setEntry((previous) => {
        if (previous.room !== room || previous.trustVersion !== trustVersion) return previous;
        const next = applyThreadOverviewCachedMetadataUpdates(previous.snapshot, updates, options);
        return next === previous.snapshot ? previous : { ...previous, snapshot: next };
      });
    },
    [room, trustVersion]
  );

  const applyUpdate = useCallback(
    (
      update: ThreadOverviewCachedMetadataUpdate | null | undefined,
      options: ApplyThreadOverviewCachedMetadataUpdatesOptions = {
        includeCompactRootBody: true,
      }
    ) => {
      if (!update) return;
      applyUpdates([update], options);
    },
    [applyUpdates]
  );

  return useMemo(
    () => ({
      ...snapshot,
      trustVersion,
      compactRootPreviewAttemptCountsRef,
      inheritedRootIdsRef,
      applyUpdate,
      applyUpdates,
    }),
    [applyUpdate, applyUpdates, snapshot, trustVersion]
  );
};
