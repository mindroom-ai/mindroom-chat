import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import type { ThreadSignals } from '../../threads/cross-room/threadSignals';
import {
  buildCompactThreadSections,
  KEEP_EMPTY_NEEDS_YOU,
  shouldKeepEmptyNeedsYou,
  type CompactThreadSection,
  type CompactThreadSectionId,
} from '../../threads/overview/compactThreadSections';
import {
  effectiveIgnoredFilter,
  projectThreadFilterState,
  type StatusCounts,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { listedThreadFilterState } from '../../event-store/timeline/roomTimelineViewState';
import {
  computeThreadRecordStatusCounts,
  computeThreadRecordTagCounts,
  filterThreadRecordRootIds,
  threadRecordBeforeResolve,
} from '../../event-store/threads/threadRecordOverview';
import { overlayCrossRoomEntryWorkflow } from '../../event-store/threads/threadWorkflowOverlay';
import type { ThreadRecord } from '../../event-store/threads/types';
import { pendingResolveOrderTs } from '../tags/threadTagPending';

import { createCrossRoomThreadMatcher, type ThreadSearchRoom } from './crossRoomThreadMatch';

export type FilterAndSortMultiRoomThreadsOptions = {
  /** Entries already scoped to this Space's visible rooms. */
  entries: readonly CrossRoomThreadIndexEntry[];
  /** Insertion-ordered room catalog for every visible room in the Space. */
  roomsById: ReadonlyMap<string, ThreadSearchRoom>;
  /** Rooms surviving the scope rules; empty means no matches. */
  allowedRoomIds: ReadonlySet<string>;
  filterState: ThreadFilterState;
  snoozeNow: number;
  quietNow?: number;
  filterNow?: number;
  viewerUserId?: string;
  userDisplayName?: (userId: string) => string | undefined;
  hasMindroomAgents: boolean;
  groupSections?: boolean;
  sectionOrder?: readonly CompactThreadSectionId[];
  pinnedKeys?: readonly string[];
  signalsOf?: (
    entry: CrossRoomThreadIndexEntry,
    forGrouping?: boolean
  ) => ThreadSignals | undefined;
  beforeResolveKey?: string;
  signalsBeforeResolve?: FilterAndSortMultiRoomThreadsOptions['signalsOf'];
  isThreadIgnored?: (entry: CrossRoomThreadIndexEntry) => boolean;
};

export type AllThreadsResult = {
  scopedTotalCount: number;
  ignoredCount: number;
  roomCounts: Map<string, number>;
  entryByKey: ReadonlyMap<string, CrossRoomThreadIndexEntry>;
  scopedRecords: ReadonlyMap<string, ThreadRecord>;
  orderedKeys: string[];
  sections: CompactThreadSection[];
  needsYouActivityTs?: ReadonlyMap<string, number>;
  nextQuietWakeTs?: number;
  nextFilterWakeTs?: number;
  statusCounts: StatusCounts;
  tagCounts: Record<string, number>;
  effectiveFilterState: ThreadFilterState;
  beforeResolve?: {
    id: string;
    itemIds: string[];
    sections?: CompactThreadSection[];
    needsYouActivityTs?: ReadonlyMap<string, number>;
  };
};

/** Filters, counts, sorts, and optionally groups already-scoped threads belonging to a Matrix Space. */
export const filterAndSortMultiRoomThreads = ({
  entries,
  roomsById,
  allowedRoomIds,
  filterState,
  snoozeNow,
  quietNow = snoozeNow,
  filterNow = quietNow,
  viewerUserId,
  userDisplayName,
  hasMindroomAgents,
  groupSections = false,
  sectionOrder,
  pinnedKeys = [],
  signalsOf,
  isThreadIgnored,
  beforeResolveKey,
  signalsBeforeResolve,
}: FilterAndSortMultiRoomThreadsOptions): AllThreadsResult => {
  const roomCounts = new Map<string, number>();
  roomsById.forEach((_, roomId) => roomCounts.set(roomId, 0));
  const effective = projectThreadFilterState(filterState, hasMindroomAgents);
  const listed = listedThreadFilterState(effective, groupSections);
  const hideIgnored = effectiveIgnoredFilter(effective) === 'exclude';
  const matcher = createCrossRoomThreadMatcher({
    state: listed,
    now: filterNow,
    roomsById,
    viewerUserId,
    userDisplayName,
    signalsOf,
  });

  // Re-key records by cross-room `entry.key` so shared single-room helpers cannot collide across rooms.
  const entryByKey = new Map<string, CrossRoomThreadIndexEntry>();
  const keyedRecordMap = new Map<string, ThreadRecord>();
  const scopedKeys: string[] = [];
  let ignoredCount = 0;
  for (const entry of entries) {
    const inScope = allowedRoomIds.has(entry.roomId);
    const { status } = entry.threadRecord;
    const ignored = isThreadIgnored?.(entry) ?? status.isIgnored ?? false;
    if (inScope && ignored) ignoredCount++;
    if (hideIgnored && ignored) continue;
    roomCounts.set(entry.roomId, (roomCounts.get(entry.roomId) ?? 0) + 1);
    if (!inScope) continue;

    const { entry: cardEntry, waitsUntil } = overlayCrossRoomEntryWorkflow(entry, {
      now: snoozeNow,
      isIgnored: ignored,
      readSignals: signalsOf,
    });
    if (waitsUntil !== undefined) matcher.wakeAt(waitsUntil);
    entryByKey.set(entry.key, cardEntry);
    keyedRecordMap.set(entry.key, { ...cardEntry.threadRecord, threadRootId: entry.key });
    scopedKeys.push(entry.key);
  }

  const statusCounts = computeThreadRecordStatusCounts(scopedKeys, keyedRecordMap, snoozeNow);
  const tagCounts = computeThreadRecordTagCounts(scopedKeys, keyedRecordMap);

  const searchMatchedKeys = matcher.active
    ? scopedKeys.filter((key) => matcher.matches(entryByKey.get(key)!))
    : scopedKeys;

  const isForUser = (key: string) => entryByKey.get(key)?.isForUser ?? false;
  // The cross-room index already matched Text, Time and agent participation.
  const recordFilter: ThreadFilterState = { ...listed, time: undefined, agent: undefined };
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
  const byActivity = (aKey: string, bKey: string) => {
    const a = entryByKey.get(aKey)!;
    const b = entryByKey.get(bKey)!;
    return (a.lastActivityTs - b.lastActivityTs) * direction || aKey.localeCompare(bKey);
  };
  orderedKeys.sort(byActivity);

  const group = (ids: string[], recordOverride?: ThreadRecord) =>
    groupSections
      ? buildCompactThreadSections({
          threadRootIds: ids,
          recordOverride,
          recordMap: keyedRecordMap,
          entryOf: (key) => entryByKey.get(key),
          resolvedTsOf: (key) => {
            const entry = entryByKey.get(key);
            return (
              entry && pendingResolveOrderTs(roomsById.get(entry.roomId)?.room, entry.threadRootId)
            );
          },
          signalsOf: (entry, item) =>
            entry &&
            (item === recordOverride
              ? signalsBeforeResolve?.({ ...entry, threadRecord: item, isResolved: false }, true)
              : signalsOf?.(entry, true)),
          pinnedRootIds: pinnedKeys,
          now: snoozeNow,
          quietNow,
          sectionOrder,
          keepEmpty: shouldKeepEmptyNeedsYou(listed) ? KEEP_EMPTY_NEEDS_YOU : undefined,
        })
      : undefined;

  const grouped = group(orderedKeys);
  const nextFilterWakeTs = matcher.nextWakeTs();
  let beforeResolve: AllThreadsResult['beforeResolve'];
  const sourceEntry = beforeResolveKey === undefined ? undefined : entryByKey.get(beforeResolveKey);
  const record = sourceEntry && threadRecordBeforeResolve(keyedRecordMap.get(sourceEntry.key));
  if (record && sourceEntry) {
    const { entry } = overlayCrossRoomEntryWorkflow(
      { ...sourceEntry, isResolved: false, threadRecord: record },
      { now: snoozeNow, readSignals: signalsBeforeResolve }
    );
    const previewMatcher = createCrossRoomThreadMatcher({
      state: listed,
      now: filterNow,
      roomsById,
      viewerUserId,
      userDisplayName,
      signalsOf: signalsBeforeResolve,
    });
    const id = sourceEntry.key;
    if (
      (!previewMatcher.active || previewMatcher.matches(entry)) &&
      filterThreadRecordRootIds([id], recordFilter, new Map([[id, record]]), snoozeNow, isForUser)
        .length
    ) {
      const itemIds = orderedKeys.includes(id)
        ? orderedKeys
        : [...orderedKeys, id].sort(byActivity);
      const sections = group(itemIds, entry.threadRecord);
      beforeResolve = {
        id,
        itemIds,
        sections: sections?.sections,
        needsYouActivityTs: sections?.needsYouActivityTs,
      };
    }
  }

  return {
    scopedTotalCount: scopedKeys.length,
    ignoredCount,
    roomCounts,
    entryByKey,
    scopedRecords: keyedRecordMap,
    orderedKeys,
    sections: grouped?.sections ?? [],
    needsYouActivityTs: grouped?.needsYouActivityTs,
    nextQuietWakeTs: grouped?.nextQuietWakeTs,
    nextFilterWakeTs,
    statusCounts,
    tagCounts,
    effectiveFilterState: effective,
    beforeResolve,
  };
};
