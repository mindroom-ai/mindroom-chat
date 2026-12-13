import { describe, expect, it, vi } from 'vitest';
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
const plan = (
  rows: [string, number][],
  { keys = rows.map(([key]) => key), ...overrides }: Partial<Options> & { keys?: string[] }
) => {
  let end = 0;
  return planThreadHistoryAnchor({
    before: noFolds,
    after: folded,
    itemCount: keys.length,
    getItemKey: (i) => keys[i]!,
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
  })!;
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
      newIndex: 6,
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
    expect(result.savePrependAnchor).toBe(true);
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
      prependAnchor: { key: '$answer', index: 5 },
    });
    expect(result.replaceCoreAnchor).toBe(true);
    expect(result.survivingAnchor?.key).toBe('$reader');
    expect(result.savePrependAnchor).toBe(true);
  });

  it('falls back to the reheadered answer if it is the last visible survivor', () => {
    const result = plan([...sizes.slice(0, -1), ['$edit', 0]], {});
    expect(result.staleKeys.has('$answer')).toBe(true);
    expect(result.replaceCoreAnchor).toBe(true);
    expect(result.survivingAnchor?.key).toBe('$answer');
  });

  it('does not call estimateSize across unmeasured rows when fold-set contents are unchanged', () => {
    const count = 10_000;
    const keys = Array.from({ length: count }, (_, i) => `$row-${i}`);
    const measurements = keys.map((key, i) => ({
      key,
      size: 100,
      start: i * 100,
      end: (i + 1) * 100,
    }));
    const cached = new Map(keys.slice(0, 40).map((key) => [key, key === '$row-5' ? 0 : 100]));
    const estimateSize = vi.fn(() => 100);

    const getItemKey = vi.fn((i: number) => keys[i]!);
    const result = planThreadHistoryAnchor({
      before: {
        foldedRowKeys: new Set(['$row-5']),
        closedBreakKeys: new Set(['$row-4']),
      },
      after: {
        foldedRowKeys: new Set(['$row-5']),
        closedBreakKeys: new Set(['$row-4']),
      },
      itemCount: count,
      getItemKey,
      measurements,
      cached,
      estimateSize,
      firstIndex: 5_000,
      baseOffset: 500_000,
      viewportHeight: 600,
      scrollHeight: count * 100,
      holdOffset: 0,
      anchorSkipLeading: 1,
    });

    expect(estimateSize).not.toHaveBeenCalled();
    expect(getItemKey).toHaveBeenCalledExactlyOnceWith(5_000);
    expect(result).toBeUndefined();
  });

  it('fast-paths unchanged fold-set contents and tail appends without skipping prepends or folds', () => {
    const count = 10_000;
    const keys = Array.from({ length: count }, (_, i) => `$row-${i}`);
    const measurements = keys.map((key, i) => ({
      key,
      size: key === '$row-5' ? 0 : 100,
      start: i * 100,
      end: (i + 1) * 100,
    }));
    const cached = new Map<string, number>([
      ['$row-4', 42],
      ['$row-5', 0],
    ]);
    const base = {
      before: { foldedRowKeys: new Set(['$row-5']), closedBreakKeys: new Set(['$row-4']) },
      after: { foldedRowKeys: new Set(['$row-5']), closedBreakKeys: new Set(['$row-4']) },
      measurements,
      cached,
      firstIndex: 5_000,
      baseOffset: 500_000,
      viewportHeight: 600,
      scrollHeight: count * 100,
      holdOffset: 0,
      anchorSkipLeading: 1,
    };

    const estimateSize = vi.fn(() => 100);
    // Pure tail append with fresh identical fold Sets skips planning in O(1).
    const withTail = [...keys, '$row-10000'];
    const getItemKey = vi.fn((i: number) => withTail[i]!);
    expect(
      planThreadHistoryAnchor({ ...base, estimateSize, itemCount: withTail.length, getItemKey })
    ).toBeUndefined();
    expect(getItemKey).toHaveBeenCalledExactlyOnceWith(5_000);
    expect(estimateSize).not.toHaveBeenCalled();

    // Prepending an older row shifts the default anchor key -> must NOT skip.
    const withPrepend = ['$row-0', '$older', ...keys.slice(1)];
    expect(
      planThreadHistoryAnchor({
        ...base,
        estimateSize,
        itemCount: withPrepend.length,
        getItemKey: (i) => withPrepend[i]!,
      })
    ).toBeDefined();

    // Changing fold-set contents or inline boundary -> must NOT skip.
    expect(
      planThreadHistoryAnchor({
        ...base,
        estimateSize,
        after: {
          foldedRowKeys: new Set(['$row-5', '$row-6']),
          closedBreakKeys: new Set(['$row-4']),
        },
        itemCount: keys.length,
        getItemKey: (i) => keys[i]!,
      })
    ).toBeDefined();
    expect(
      planThreadHistoryAnchor({
        ...base,
        estimateSize,
        after: { ...base.after, inlineBoundaryKey: '$row-4' },
        itemCount: keys.length,
        getItemKey: (i) => keys[i]!,
      })
    ).toBeDefined();
  });
});
