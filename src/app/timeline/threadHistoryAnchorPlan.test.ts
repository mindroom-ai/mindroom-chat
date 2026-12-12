import { describe, expect, it } from 'vitest';
import { planThreadHistoryAnchor, type ThreadHistoryFolds } from './threadHistoryAnchorPlan';

type Options = Parameters<typeof planThreadHistoryAnchor>[0];
const noFolds: ThreadHistoryFolds = { foldedRowKeys: new Set(), closedBreakKeys: new Set() };
const folded: ThreadHistoryFolds = {
  foldedRowKeys: new Set(['$progress-2']),
  closedBreakKeys: new Set(['$progress-1']),
};
const sizes: [string, number][] = [
  ['$root', 100],
  ['$progress-1', 80],
  ['$progress-2', 60],
  ['$reaction', 0],
  ['$answer', 52],
  ['$reader', 120],
];
const plan = (rows: [string, number][], overrides: Partial<Options>) => {
  let end = 0;
  return planThreadHistoryAnchor({
    before: noFolds,
    after: folded,
    keys: rows.map(([key]) => key),
    measurements: rows.map(([key, size]) => {
      const start = end;
      end += size;
      return { key, size, start, end };
    }),
    cached: new Map(rows),
    estimateSize: () => 100,
    baseOffset: 110,
    viewportHeight: 200,
    scrollHeight: 430,
    holdOffset: 0,
    anchorSkipLeading: 1,
    firstIndex: 1,
    ...overrides,
  });
};

describe('planThreadHistoryAnchor', () => {
  it('evicts the answer after a folded span even with a zero-sized reaction in between', () => {
    const keys = ['$root', '$question', ...sizes.slice(1).map(([key]) => key)];
    const result = plan(sizes, { keys });
    expect(result.reheaderedKeys).toEqual(new Set(['$answer']));
    expect(result.staleKeys).toEqual(new Set(['$progress-1', '$progress-2', '$answer']));
    expect(result.replaceCoreAnchor).toBe(true);
    expect(result.survivingAnchor).toEqual({
      key: '$reader',
      oldIndex: 5,
      oldStart: 292,
      anchorOffset: -182,
      baseOffset: 110,
    });
  });

  it('keeps the measured first reply as the anchor when an ordinary prepend replaces its predecessor', () => {
    // The inline boundary disappears and the first reply still groups with the row just above it.
    // The estimate for that already-mounted reply is 18px taller than its unchanged DOM height.
    const result = plan(
      [
        ['$root', 108],
        ['$220', 184],
        ['$221', 184],
      ],
      {
        before: { ...noFolds, inlineBoundaryKey: '$root' },
        after: noFolds,
        keys: ['$root', '$219', '$220', '$221'],
        estimateSize: () => 202,
        baseOffset: 0,
        viewportHeight: 704,
        scrollHeight: 6_360,
        firstIndex: 0,
      }
    );
    expect(result.reheaderedKeys.size).toBe(0);
    expect(result.staleKeys).toEqual(new Set(['$root']));
    expect(result.survivingAnchor?.key).toBe('$220');
    expect(result.replaceCoreAnchor).toBe(true);
    expect(result.prependAnchorKey).toBe('$220');
  });

  it('ignores an inserted rowless event between a newly unfolded row and its answer', () => {
    const rows: [string, number][] = [...sizes.slice(0, 3), ['$reopened', 0], ...sizes.slice(4)];
    const result = plan(rows, {
      before: { ...noFolds, foldedRowKeys: new Set(['$reopened']) },
      after: noFolds,
      keys: ['$root', '$progress-1', '$progress-2', '$reopened', '$edit', '$answer', '$reader'],
      estimateSize: (index) => (index === 4 ? 0 : 100),
      firstIndex: 4,
      // The default anchor reheaders even without a measured answer or fold to evict.
      cached: new Map(rows.filter(([key]) => key !== '$answer' && key !== '$reopened')),
    });
    expect(result.reheaderedKeys).toEqual(new Set(['$answer']));
    expect(result.staleKeys.size).toBe(0);
    expect(result.replaceCoreAnchor).toBe(true);
    expect(result.survivingAnchor?.key).toBe('$reader');
  });

  it('skips the earlier insertion when the delayed fold reheaders the saved prepend anchor', () => {
    const result = plan([['$root', 100], ['$question', 150], ...sizes.slice(1)], {
      baseOffset: 140,
      prependAnchor: '$answer',
    });
    expect(result.replaceCoreAnchor).toBe(true);
    expect(result.survivingAnchor?.key).toBe('$reader');
    expect(result.prependAnchorKey).toBe('$reader');
  });

  it('falls back to the reheadered answer if it is the last visible survivor', () => {
    const result = plan([...sizes.slice(0, -1), ['$edit', 0]], {});
    expect(result.staleKeys.has('$answer')).toBe(true);
    expect(result.replaceCoreAnchor).toBe(true);
    expect(result.survivingAnchor?.key).toBe('$answer');
  });
});
