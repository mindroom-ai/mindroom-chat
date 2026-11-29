import {
  normalizeThreadSearchText,
  type CrossRoomThreadIndexEntry,
} from '../../threads/cross-room/crossRoomThreadIndex';
import type { ThreadSignals } from '../../threads/cross-room/threadSignals';
import {
  buildCompactThreadSections,
  type CompactThreadSection,
  type CompactThreadSectionId,
} from '../../threads/overview/compactThreadSections';
import {
  projectThreadFilterState,
  type StatusCounts,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  computeThreadRecordStatusCounts,
  computeThreadRecordTagCounts,
  computeThreadWorkflowCounts,
  filterThreadRecordRootIds,
} from '../../event-store/threads/threadRecordOverview';
import type { ThreadWorkflowCounts } from '../../event-store/threads/threadWorkflow';
import type { ThreadRecord } from '../../event-store/threads/types';

import type { SpaceRoomItem } from './roomCatalog';

/** Prunes room selection to currently visible rooms; returns undefined (= All) when empty or full. */
export const pruneSpaceRoomSelection = (
  selectedRoomIds: ReadonlySet<string> | undefined,
  allRoomIds: readonly string[]
): Set<string> | undefined => {
  if (!selectedRoomIds || selectedRoomIds.size === 0) return undefined;
  const valid = new Set(allRoomIds);
  const pruned = new Set<string>();
  selectedRoomIds.forEach((id) => {
    if (valid.has(id)) pruned.add(id);
  });
  return pruned.size === 0 || pruned.size === valid.size ? undefined : pruned;
};

/**
 * Toggles a room in or out of selection (matching People/Tags dropdown semantics):
 * clicking a room while showing all rooms downselects to that 1 room; unchecking the
 * last chosen room or checking every room resets to undefined (all rooms).
 */
export const toggleSpaceRoomSelection = (
  selectedRoomIds: ReadonlySet<string> | undefined,
  roomId: string,
  allRoomIds: readonly string[]
): Set<string> | undefined => {
  const next = new Set(pruneSpaceRoomSelection(selectedRoomIds, allRoomIds));
  if (next.has(roomId)) next.delete(roomId);
  else next.add(roomId);
  return pruneSpaceRoomSelection(next, allRoomIds);
};

/**
 * Toggles a subspace group of rooms: if every room in `groupRoomIds` is already selected, removes
 * them; otherwise adds them all. Empty or full selections normalize to `undefined` (all rooms).
 */
export const toggleSpaceRoomGroupSelection = (
  selectedRoomIds: ReadonlySet<string> | undefined,
  groupRoomIds: readonly string[],
  allRoomIds: readonly string[]
): Set<string> | undefined => {
  const valid = new Set(allRoomIds);
  const target = groupRoomIds.filter((id) => valid.has(id));
  const current = pruneSpaceRoomSelection(selectedRoomIds, allRoomIds);
  if (target.length === 0) return current;
  const next = new Set(current);
  const allSelected = target.every((id) => next.has(id));
  target.forEach((id) => {
    if (allSelected) next.delete(id);
    else next.add(id);
  });
  return pruneSpaceRoomSelection(next, allRoomIds);
};

export type FilterAndSortMultiRoomThreadsOptions = {
  /** Entries already scoped to this Space's visible rooms. */
  entries: readonly CrossRoomThreadIndexEntry[];
  /** Insertion-ordered room catalog for every visible room in the Space. */
  roomsById: ReadonlyMap<string, Pick<SpaceRoomItem, 'name'>>;
  /** Already-pruned room selection (`undefined` means all rooms in the Space). */
  selectedRoomIds: ReadonlySet<string> | undefined;
  filterState: ThreadFilterState;
  simpleMode: boolean;
  snoozeNow: number;
  quietNow?: number;
  hasMindroomAgents: boolean;
  groupSections?: boolean;
  sectionOrder?: readonly CompactThreadSectionId[];
  pinnedKeys?: readonly string[];
  signalsOf?: (entry: CrossRoomThreadIndexEntry) => ThreadSignals | undefined;
};

export type AllThreadsResult = {
  scopedTotalCount: number;
  roomCounts: Map<string, number>;
  entryByKey: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  scopedRecords: ReadonlyMap<string, ThreadRecord>;
  orderedKeys: string[];
  sections: CompactThreadSection[];
  nextQuietWakeTs?: number;
  bucketCounts: ThreadWorkflowCounts;
  statusCounts: StatusCounts;
  tagCounts: Record<string, number>;
  effectiveFilterState: ThreadFilterState;
};

/** Filters, counts, sorts, and optionally groups already-scoped threads belonging to a Matrix Space. */
export const filterAndSortMultiRoomThreads = ({
  entries,
  roomsById,
  selectedRoomIds,
  filterState,
  simpleMode,
  snoozeNow,
  quietNow = snoozeNow,
  hasMindroomAgents,
  groupSections = false,
  sectionOrder,
  pinnedKeys = [],
  signalsOf,
}: FilterAndSortMultiRoomThreadsOptions): AllThreadsResult => {
  const roomCounts = new Map<string, number>();
  roomsById.forEach((_, roomId) => roomCounts.set(roomId, 0));
  entries.forEach((entry) => {
    roomCounts.set(entry.roomId, (roomCounts.get(entry.roomId) ?? 0) + 1);
  });

  const scoped = selectedRoomIds
    ? entries.filter((entry) => selectedRoomIds.has(entry.roomId))
    : entries;

  // Re-key records by cross-room `entry.key` so shared single-room helpers cannot collide across rooms.
  const entryByKey = new Map<string, CrossRoomThreadIndexEntry>();
  const keyedRecordMap = new Map<string, ThreadRecord>();
  const scopedKeys: string[] = [];
  scoped.forEach((entry) => {
    entryByKey.set(entry.key, entry);
    keyedRecordMap.set(entry.key, { ...entry.threadRecord, threadRootId: entry.key });
    scopedKeys.push(entry.key);
  });

  const statusCounts = computeThreadRecordStatusCounts(scopedKeys, keyedRecordMap, snoozeNow);
  const tagCounts = computeThreadRecordTagCounts(scopedKeys, keyedRecordMap);

  const effective: ThreadFilterState = {
    ...projectThreadFilterState(filterState, simpleMode, hasMindroomAgents),
    rooms: selectedRoomIds ? [...selectedRoomIds].sort() : undefined,
  };
  const searchTokens = normalizeThreadSearchText(effective.freeText).split(' ').filter(Boolean);
  const searchMatchedKeys =
    searchTokens.length > 0
      ? scopedKeys.filter((key) => {
          const entry = entryByKey.get(key)!;
          const roomName = roomsById.get(entry.roomId)?.name ?? entry.roomName;
          const haystack = normalizeThreadSearchText(`${entry.searchableText} ${roomName}`);
          return searchTokens.every((token) => haystack.includes(token));
        })
      : scopedKeys;

  const isForUser = (key: string) => entryByKey.get(key)?.isForUser ?? false;
  const recordFilter: ThreadFilterState = { ...effective, freeText: '' };
  const bucketCounts = computeThreadWorkflowCounts(
    searchMatchedKeys,
    keyedRecordMap,
    recordFilter,
    snoozeNow,
    isForUser
  );
  const orderedKeys = [
    ...filterThreadRecordRootIds(
      searchMatchedKeys,
      recordFilter,
      keyedRecordMap,
      snoozeNow,
      isForUser
    ),
  ];

  const direction = effective.sortDirection === 'asc' ? 1 : -1;
  orderedKeys.sort((aKey, bKey) => {
    const a = entryByKey.get(aKey)!;
    const b = entryByKey.get(bKey)!;
    return (a.lastActivityTs - b.lastActivityTs) * direction || aKey.localeCompare(bKey);
  });

  const grouped = groupSections
    ? buildCompactThreadSections({
        threadRootIds: orderedKeys,
        recordMap: keyedRecordMap,
        entryOf: (key) => entryByKey.get(key),
        signalsOf: (entry) => signalsOf?.(entry),
        pinnedRootIds: pinnedKeys,
        now: snoozeNow,
        quietNow,
        sectionOrder,
      })
    : undefined;

  return {
    scopedTotalCount: scoped.length,
    roomCounts,
    entryByKey,
    scopedRecords: keyedRecordMap,
    orderedKeys,
    sections: grouped?.sections ?? [],
    nextQuietWakeTs: grouped?.nextQuietWakeTs,
    bucketCounts,
    statusCounts,
    tagCounts,
    effectiveFilterState: effective,
  };
};

export type ResolveComposerTargetRoomOptions = {
  activeRoomIds: readonly string[];
  sendableRoomIds: readonly string[];
  currentTargetRoomId?: string;
  hasDraft: boolean;
  allowUnfilteredFallback?: boolean;
};

export type ComposerTargetResolution = {
  targetRoomId: string | undefined;
  destinationRoomIds: string[];
};

/**
 * Resolves the destination room and eligible destination list for the Space bottom composer.
 * Draft safety invariant: while `hasDraft` is true and `currentTargetRoomId` is sendable,
 * keep `currentTargetRoomId` (and include it in `destinationRoomIds`) even when room filters change.
 */
export const resolveComposerTargetRoom = ({
  activeRoomIds,
  sendableRoomIds,
  currentTargetRoomId,
  hasDraft,
  allowUnfilteredFallback = false,
}: ResolveComposerTargetRoomOptions): ComposerTargetResolution => {
  const sendableSet = new Set(sendableRoomIds);
  const activeSendable = activeRoomIds.filter((roomId) => sendableSet.has(roomId));
  const baseDestinations =
    activeSendable.length > 0 || !allowUnfilteredFallback ? activeSendable : [...sendableRoomIds];

  if (hasDraft && currentTargetRoomId && sendableSet.has(currentTargetRoomId)) {
    const destinationRoomIds = baseDestinations.includes(currentTargetRoomId)
      ? baseDestinations
      : [currentTargetRoomId, ...baseDestinations];
    return { targetRoomId: currentTargetRoomId, destinationRoomIds };
  }

  const targetRoomId =
    currentTargetRoomId && baseDestinations.includes(currentTargetRoomId)
      ? currentTargetRoomId
      : baseDestinations[0];
  return { targetRoomId, destinationRoomIds: baseDestinations };
};
