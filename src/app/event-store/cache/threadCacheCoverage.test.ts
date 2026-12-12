import { describe, expect, it } from 'vitest';
import {
  buildThreadCacheCoverage,
  hasThreadCacheBackwardGap,
  hasThreadCacheKnownBackwardStart,
  hasUsableThreadCacheSnapshot,
  hasUnloadedOlderThreadSlice,
  isCompleteThreadCacheCoverage,
} from './threadCacheCoverage';

describe('threadCacheCoverage', () => {
  it.each([
    ['tiny sync slice', {}, true],
    ['all replies present', { loadedReplyCount: 80 }, false],
    ['complete including redacted or silent replies', { firstPageLoaded: true }, false],
    ['empty', { expectedReplyCount: 0, loadedReplyCount: 0 }, false],
    ['unknown count', { expectedReplyCount: undefined }, false],
    ['targeted', { targetedOpen: true }, false],
    [
      'known cache start',
      { coverage: buildThreadCacheCoverage({ eventCount: 8, backwardToken: null }) },
      false,
    ],
  ] as const)('infers older replies only with positive evidence: %s', (_name, override, wanted) => {
    const unloadedOlderSlice = hasUnloadedOlderThreadSlice({
      loadedReplyCount: 8,
      expectedReplyCount: 80,
      firstPageLoaded: false,
      targetedOpen: false,
      ...override,
    });
    expect(unloadedOlderSlice).toBe(wanted);
  });

  it('treats a string backward token as an older-message gap', () => {
    const coverage = buildThreadCacheCoverage({
      eventCount: 3,
      backwardToken: 'tok',
      relationSnapshotComplete: true,
      snapshotComplete: false,
      tailLoaded: true,
    });

    expect(hasThreadCacheBackwardGap(coverage)).toBe(true);
    expect(hasThreadCacheKnownBackwardStart(coverage)).toBe(false);
  });

  it('treats an explicit null backward token as known room history start', () => {
    const coverage = buildThreadCacheCoverage({
      eventCount: 3,
      backwardToken: null,
      relationSnapshotComplete: true,
      snapshotComplete: true,
      tailLoaded: true,
    });

    expect(hasThreadCacheBackwardGap(coverage)).toBe(false);
    expect(hasThreadCacheKnownBackwardStart(coverage)).toBe(true);
    expect(
      isCompleteThreadCacheCoverage({
        coverage,
        hasLocalSnapshot: true,
      })
    ).toBe(true);
  });

  it('does not accept complete metadata without a usable local snapshot', () => {
    const coverage = buildThreadCacheCoverage({
      eventCount: 0,
      backwardToken: null,
      hasMoreBackward: false,
      relationSnapshotComplete: true,
      snapshotComplete: true,
      tailLoaded: true,
    });

    expect(hasUsableThreadCacheSnapshot({ eventCount: 0, rootPresent: false })).toBe(false);
    expect(
      isCompleteThreadCacheCoverage({
        coverage,
        hasLocalSnapshot: false,
      })
    ).toBe(false);
  });

  it('treats count-proven coverage as complete for paint even when relations are unproven', () => {
    const coverage = buildThreadCacheCoverage({
      eventCount: 2,
      hasMoreBackward: false,
      relationSnapshotComplete: false,
      snapshotComplete: true,
      tailLoaded: true,
    });

    expect(
      isCompleteThreadCacheCoverage({
        coverage,
        hasLocalSnapshot: true,
      })
    ).toBe(true);
  });

  it('treats partial coverage as incomplete for paint', () => {
    const coverage = buildThreadCacheCoverage({
      eventCount: 2,
      backwardToken: 'tok',
      relationSnapshotComplete: false,
      snapshotComplete: false,
      tailLoaded: true,
    });

    expect(
      isCompleteThreadCacheCoverage({
        coverage,
        hasLocalSnapshot: true,
      })
    ).toBe(false);
  });
});
