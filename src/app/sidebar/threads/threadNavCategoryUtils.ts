import type { LiveThreadWorkflowRow } from '../../threads/page/liveThreadWorkflow';
import { compareCrossRoomThreadEntries } from '../../threads/cross-room/crossRoomThreadOrder';
export const MAX_SIDEBAR_THREADS = 50;

type Compare = (left: LiveThreadWorkflowRow, right: LiveThreadWorkflowRow) => number;

/** Pinned threads first, by pin rank, then the rest by `compare`. */
const pinnedFirst =
  (pinnedRanks: ReadonlyMap<string, number>, compare: Compare): Compare =>
  (left, right) => {
    const leftPinnedRank = pinnedRanks.get(left.entry.key);
    const rightPinnedRank = pinnedRanks.get(right.entry.key);

    if (leftPinnedRank !== undefined && rightPinnedRank !== undefined) {
      return leftPinnedRank - rightPinnedRank;
    }
    if (leftPinnedRank !== undefined) return -1;
    if (rightPinnedRank !== undefined) return 1;

    return compare(left, right);
  };

const byRecentActivity: Compare = (left, right) =>
  compareCrossRoomThreadEntries(left.entry, right.entry);

const byWorkflowPriority: Compare = (left, right) =>
  left.section === right.section
    ? right.sortTs - left.sortTs || byRecentActivity(left, right)
    : left.section === 'working'
      ? -1
      : 1;

/** Group is a presentation change, not a change in membership, even at the display limit. */
export function buildLiveThreadDockRows(
  scoped: readonly LiveThreadWorkflowRow[],
  pinnedThreadKeys: string[],
  limit = MAX_SIDEBAR_THREADS
) {
  const pinnedRanks = new Map(pinnedThreadKeys.map((threadKey, index) => [threadKey, index]));
  const totals = { idle: 0, working: 0 };
  for (const { section } of scoped) totals[section] += 1;
  // Pins reserve space first; running work takes priority over unpinned Needs you rows.
  const capped = [...scoped]
    .sort(pinnedFirst(pinnedRanks, byWorkflowPriority))
    .slice(0, Math.max(0, limit));
  const sections = (['idle', 'working'] as const).flatMap((id) => {
    const entries = capped.filter(({ section }) => section === id).map(({ entry }) => entry);
    return entries.length ? [{ id, entries, total: totals[id] }] : [];
  });
  const flat = capped.sort(pinnedFirst(pinnedRanks, byRecentActivity)).map(({ entry }) => entry);
  return { totals, flat, sections };
}
