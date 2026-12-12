import type { LiveThreadWorkflowRow } from '../../threads/page/liveThreadWorkflow';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import { compareCrossRoomThreadEntries } from '../../threads/cross-room/crossRoomThreadOrder';
export const MAX_SIDEBAR_THREADS = 50;

type Compare = (left: CrossRoomThreadIndexEntry, right: CrossRoomThreadIndexEntry) => number;

/** Pinned threads first, by pin rank, then the rest by `compare`. */
const pinnedFirst = (pinnedThreadKeys: string[], compare: Compare): Compare => {
  const pinnedRanks = new Map(
    pinnedThreadKeys.map((threadKey, index) => [threadKey, index] as const)
  );
  return (left, right) => {
    const leftPinnedRank = pinnedRanks.get(left.key);
    const rightPinnedRank = pinnedRanks.get(right.key);

    if (leftPinnedRank !== undefined && rightPinnedRank !== undefined) {
      return leftPinnedRank - rightPinnedRank;
    }
    if (leftPinnedRank !== undefined) return -1;
    if (rightPinnedRank !== undefined) return 1;

    return compare(left, right);
  };
};

/** Earlier group fold IDs still used by the sidebar's shared storage defaults. */
export type SidebarThreadSectionId = 'working' | 'later' | 'idle' | 'quiet' | 'resolved';

/** Newest first by `tsOf`, ties in the usual cross-room order. */
const byTsDesc =
  (tsOf: (entry: CrossRoomThreadIndexEntry) => number): Compare =>
  (left, right) =>
    tsOf(right) - tsOf(left) || compareCrossRoomThreadEntries(left, right);

/** Group is a presentation change, not a change in membership, even at the display limit. */
export function buildLiveThreadDockRows(
  scoped: readonly LiveThreadWorkflowRow[],
  pinnedThreadKeys: string[],
  limit = MAX_SIDEBAR_THREADS
) {
  const totals = { idle: 0, working: 0 };
  const times = new Map<string, number>();
  for (const { entry, section, sortTs } of scoped) {
    totals[section] += 1;
    times.set(entry.key, sortTs);
  }
  const pinnedFirstOrder = pinnedFirst(pinnedThreadKeys, compareCrossRoomThreadEntries);
  const capped = [...scoped]
    .sort((a, b) => pinnedFirstOrder(a.entry, b.entry))
    .slice(0, Math.max(0, limit));
  const sections = (['idle', 'working'] as const).flatMap((id) => {
    const entries = capped
      .filter(({ section }) => section === id)
      .map(({ entry }) => entry)
      .sort(
        pinnedFirst(
          pinnedThreadKeys,
          byTsDesc((entry) => times.get(entry.key) ?? entry.lastActivityTs)
        )
      );
    return entries.length ? [{ id, entries, total: totals[id] }] : [];
  });
  return { totals, flat: capped.map(({ entry }) => entry), sections };
}
