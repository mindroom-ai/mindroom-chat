import type { ThreadCacheCoverage } from '../threads/types';

type BuildThreadCacheCoverageOptions = Pick<ThreadCacheCoverage, 'eventCount'> &
  Partial<ThreadCacheCoverage>;

export const buildThreadCacheCoverage = ({
  eventCount,
  oldestTs,
  newestTs,
  backwardToken,
  hasMoreBackward,
  snapshotComplete,
  relationSnapshotComplete,
  tailLoaded,
  expectedReplyCount,
}: BuildThreadCacheCoverageOptions): ThreadCacheCoverage => ({
  eventCount,
  oldestTs,
  newestTs,
  backwardToken,
  hasMoreBackward: hasMoreBackward ?? (typeof backwardToken === 'string' ? true : undefined),
  snapshotComplete,
  relationSnapshotComplete: relationSnapshotComplete === true,
  tailLoaded: tailLoaded === true,
  expectedReplyCount,
});

export const hasThreadCacheBackwardGap = (coverage: ThreadCacheCoverage): boolean =>
  coverage.hasMoreBackward === true || typeof coverage.backwardToken === 'string';

export const hasThreadCacheKnownBackwardStart = (coverage: ThreadCacheCoverage): boolean =>
  coverage.hasMoreBackward === false || coverage.backwardToken === null;

export const hasUsableThreadCacheSnapshot = ({
  eventCount,
  rootPresent,
}: {
  eventCount: number;
  rootPresent: boolean;
}): boolean => eventCount > 0 || rootPresent;

/**
 * Coverage decides first paint, not revalidation. `relationSnapshotComplete` is only
 * proven by a full `/relations` drain; it drives background prewarm, not this decision.
 */
export const isCompleteThreadCacheCoverage = ({
  coverage,
  hasLocalSnapshot,
}: {
  coverage: ThreadCacheCoverage;
  hasLocalSnapshot: boolean;
}): boolean =>
  hasLocalSnapshot &&
  coverage.snapshotComplete === true &&
  coverage.tailLoaded &&
  hasThreadCacheKnownBackwardStart(coverage);

export const hasUnloadedOlderThreadSlice = ({
  coverage,
  loadedReplyCount,
  expectedReplyCount,
  firstPageLoaded,
  targetedOpen,
}: {
  coverage?: ThreadCacheCoverage;
  loadedReplyCount: number;
  expectedReplyCount?: number;
  firstPageLoaded: boolean;
  targetedOpen: boolean;
}): boolean => {
  const cacheCoversExpected =
    coverage !== undefined &&
    hasThreadCacheKnownBackwardStart(coverage) &&
    (typeof expectedReplyCount !== 'number' ||
      typeof coverage.expectedReplyCount !== 'number' ||
      coverage.expectedReplyCount >= expectedReplyCount);
  return (
    !targetedOpen &&
    !firstPageLoaded &&
    !cacheCoversExpected &&
    typeof expectedReplyCount === 'number' &&
    expectedReplyCount > 0 &&
    loadedReplyCount < expectedReplyCount
  );
};
