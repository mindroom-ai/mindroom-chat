import {
  hasNarrowingThreadFilters,
  THREAD_FILTER_KEYS,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { compareThreadRecordsByLastReply } from '../../event-store/threads/threadRecordActivity';
import type { ThreadRecord } from '../../event-store/threads/types';
import {
  classifyThreadWorkflow,
  isQuietThread,
  nextThreadQuietTs,
  threadQuietActivityTs,
  threadReturnTs,
  type ThreadWorkflowBucket,
} from '../../event-store/threads/threadWorkflow';
import { listedThreadFilterState } from '../../event-store/timeline/roomTimelineViewState';
import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import type { ThreadSignals } from '../cross-room/threadSignals';

export type CompactThreadSectionId = ThreadWorkflowBucket | 'quiet';
export type CompactLaterSort = 'lastReply' | 'nextUp';

export const KEEP_EMPTY_NEEDS_YOU: readonly CompactThreadSectionId[] = ['needsYou'];

const NON_NEEDS_YOU_STATUS_KEYS = ['resolved', 'snoozed', 'idle'] as const;

export const shouldKeepEmptyNeedsYou = (state: ThreadFilterState | undefined): boolean => {
  if (!state) return true;
  if (state.statusMode === 'or') {
    const includeKeys = THREAD_FILTER_KEYS.filter((key) => state[key] === 'include');
    return !(
      includeKeys.length > 0 &&
      includeKeys.every((key) => NON_NEEDS_YOU_STATUS_KEYS.some((status) => status === key))
    );
  }
  return !NON_NEEDS_YOU_STATUS_KEYS.some((key) => state[key] === 'include');
};

export const isNeedsYouEmptyFiltered = (state: ThreadFilterState | undefined): boolean =>
  Boolean(
    state &&
    hasNarrowingThreadFilters({
      ...listedThreadFilterState(state, true),
      unsupportedQuery: '',
    })
  );

/** The sections in workflow-tab order, with Quiet folded before Done. */
export const COMPACT_THREAD_SECTION_ORDER: readonly CompactThreadSectionId[] = [
  'needsYou',
  'working',
  'later',
  'quiet',
  'done',
];

export const isCompactThreadSectionId = (value: unknown): value is CompactThreadSectionId =>
  COMPACT_THREAD_SECTION_ORDER.some((id) => id === value);

/** Keeps valid unique saved section IDs and appends any missing IDs in canonical order. */
export const normalizeCompactSectionOrder = (order: unknown): CompactThreadSectionId[] => {
  const seen = new Set<CompactThreadSectionId>();
  const normalized: CompactThreadSectionId[] = [];
  if (Array.isArray(order)) {
    for (const id of order) {
      if (isCompactThreadSectionId(id) && !seen.has(id)) {
        seen.add(id);
        normalized.push(id);
      }
    }
  }
  for (const id of COMPACT_THREAD_SECTION_ORDER) {
    if (!seen.has(id)) {
      seen.add(id);
      normalized.push(id);
    }
  }
  return normalized;
};

/** One section of a Compact room's cards, in its order. */
export type CompactThreadSection = { id: CompactThreadSectionId; rootIds: string[] };

type BuildCompactThreadSectionsInput = {
  threadRootIds: readonly string[];
  recordMap: ReadonlyMap<string, ThreadRecord>;
  entryOf: (rootId: string) => CrossRoomThreadIndexEntry | undefined;
  resolvedTsOf?: (rootId: string) => number | undefined;
  signalsOf: (
    entry: CrossRoomThreadIndexEntry | undefined,
    record: ThreadRecord
  ) => ThreadSignals | undefined;
  pinnedRootIds: readonly string[];
  now: number;
  quietNow?: number;
  sectionOrder?: readonly CompactThreadSectionId[];
  keepEmpty?: readonly CompactThreadSectionId[];
  laterSort?: CompactLaterSort;
};

type Compare = (left: ThreadRecord, right: ThreadRecord) => number;

/**
 * The Compact room's listed threads in workflow buckets (`classifyThreadWorkflow` at `now`),
 * splitting read, inactive Open threads into Quiet (`isQuietThread` at `quietNow`), empty
 * sections omitted unless requested and there are listed cards. Open and Quiet sort by
 * `threadQuietActivityTs` (reading `signalsOf` once per Open candidate); pinned threads
 * lead their section.
 */
export const buildCompactThreadSections = ({
  threadRootIds,
  recordMap,
  entryOf,
  resolvedTsOf,
  signalsOf,
  pinnedRootIds,
  now,
  quietNow = now,
  sectionOrder,
  keepEmpty,
  laterSort = 'nextUp',
}: BuildCompactThreadSectionsInput): {
  sections: CompactThreadSection[];
  needsYouActivityTs: ReadonlyMap<string, number>;
  compareLater: (left: string, right: string) => number;
  nextQuietWakeTs?: number;
} => {
  const grouped: Record<CompactThreadSectionId, ThreadRecord[]> = {
    working: [],
    needsYou: [],
    later: [],
    quiet: [],
    done: [],
  };
  const pinRanks = new Map(pinnedRootIds.map((rootId, index) => [rootId, index] as const));
  const finishedTs = new Map<ThreadRecord, number>();
  let nextQuietWakeTs: number | undefined;

  threadRootIds.forEach((rootId) => {
    const item = recordMap.get(rootId);
    if (!item) return;
    const bucket = classifyThreadWorkflow(item.status, now);
    if (bucket !== 'needsYou') {
      grouped[bucket].push(item);
      return;
    }
    const signals = signalsOf(entryOf(item.threadRootId), item);
    const quietInput = { ...item.status, isPinned: pinRanks.has(item.threadRootId), signals };
    finishedTs.set(
      item,
      threadQuietActivityTs({
        ...item.status,
        outcomeTs: signals?.outcome?.ts,
        newsTs: signals?.newsTs,
        now: quietNow,
      })
    );
    if (isQuietThread(quietInput, quietNow)) {
      grouped.quiet.push(item);
    } else {
      grouped.needsYou.push(item);
      const wakeTs = nextThreadQuietTs(quietInput, quietNow);
      if (wakeTs !== undefined && (nextQuietWakeTs === undefined || wakeTs < nextQuietWakeTs)) {
        nextQuietWakeTs = wakeTs;
      }
    }
  });

  const activityOf = (item: ThreadRecord) => item.status.lastActivityTs ?? 0;
  const byActivity: Compare = (left, right) =>
    activityOf(right) - activityOf(left) || left.threadRootId.localeCompare(right.threadRootId);
  const newestFirst =
    (tsOf: (item: ThreadRecord) => number): Compare =>
    (left, right) =>
      tsOf(right) - tsOf(left) || byActivity(left, right);
  const byFinished = newestFirst((item) => finishedTs.get(item) ?? 0);
  const compares: Record<CompactThreadSectionId, Compare> = {
    working: newestFirst(
      (item) => entryOf(item.threadRootId)?.rootTs ?? item.eventBounds?.oldestTs ?? activityOf(item)
    ),
    needsYou: byFinished,
    later:
      laterSort === 'lastReply'
        ? compareThreadRecordsByLastReply
        : (left, right) =>
            threadReturnTs(left.status, now) - threadReturnTs(right.status, now) ||
            byActivity(left, right),
    quiet: byFinished,
    done: newestFirst((item) => {
      const id = item.threadRootId;
      return entryOf(id)?.resolvedTs ?? resolvedTsOf?.(id) ?? activityOf(item);
    }),
  };

  const pinnedFirst =
    (compare: Compare): Compare =>
    (left, right) => {
      const leftRank = pinRanks.get(left.threadRootId);
      const rightRank = pinRanks.get(right.threadRootId);
      if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
      if (leftRank !== undefined) return -1;
      if (rightRank !== undefined) return 1;
      return compare(left, right);
    };

  const compareLater = pinnedFirst(compares.later);
  const orderedIds = sectionOrder
    ? normalizeCompactSectionOrder(sectionOrder)
    : COMPACT_THREAD_SECTION_ORDER;
  const hasCards = orderedIds.some((id) => grouped[id].length > 0);
  const sections = orderedIds.flatMap((id) =>
    grouped[id].length > 0 || (hasCards && keepEmpty?.includes(id))
      ? [
          {
            id,
            rootIds: grouped[id]
              .sort(id === 'later' ? compareLater : pinnedFirst(compares[id]))
              .map((item) => item.threadRootId),
          },
        ]
      : []
  );
  const needsYouActivityTs = new Map(
    grouped.needsYou.map((item) => [item.threadRootId, finishedTs.get(item) ?? 0] as const)
  );
  return {
    sections,
    needsYouActivityTs,
    // Both IDs come from the live sections built from this map.
    compareLater: (left, right) => compareLater(recordMap.get(left)!, recordMap.get(right)!),
    ...(nextQuietWakeTs !== undefined && { nextQuietWakeTs }),
  };
};
