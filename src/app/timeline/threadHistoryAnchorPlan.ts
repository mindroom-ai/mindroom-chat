import type { VirtualItem } from '@tanstack/react-virtual';

type RowKey = VirtualItem['key'];
type Measurement = Pick<VirtualItem, 'key' | 'size' | 'start' | 'end'>;

export type ThreadHistoryFolds = {
  foldedRowKeys: ReadonlySet<RowKey>;
  closedBreakKeys: ReadonlySet<RowKey>;
  inlineBoundaryKey?: RowKey;
};

type Options = {
  before: ThreadHistoryFolds;
  after: ThreadHistoryFolds;
  measurements: readonly Measurement[];
  cached: ReadonlyMap<RowKey, number>;
  keys: readonly RowKey[];
  estimateSize: (index: number) => number;
  firstIndex: number;
  baseOffset: number;
  viewportHeight: number;
  scrollHeight: number;
  holdOffset: number;
  anchorSkipLeading: number;
  prependAnchor?: RowKey;
};

type HistoryAnchor = {
  key: RowKey;
  oldIndex: number;
  oldStart: number;
  anchorOffset: number;
  baseOffset: number;
};

export const boundarySizeEvictions = (
  before: RowKey | undefined,
  after: RowKey | undefined,
  cached: ReadonlyMap<RowKey, number>
): Set<RowKey> | undefined => {
  if (before === after) return undefined;
  const staleKeys = new Set<RowKey>();
  for (const key of [before, after]) {
    if (key !== undefined && cached.has(key)) staleKeys.add(key);
  }
  return staleKeys.size ? staleKeys : undefined;
};

const foldSizeEvictions = (
  before: ThreadHistoryFolds,
  after: ThreadHistoryFolds,
  cached: Options['cached']
) => {
  const staleKeys = new Set<RowKey>();
  for (const key of after.foldedRowKeys)
    if (cached.has(key) && cached.get(key) !== 0) staleKeys.add(key);
  for (const key of before.foldedRowKeys)
    if (!after.foldedRowKeys.has(key) && cached.get(key) === 0) staleKeys.add(key);
  for (const key of after.closedBreakKeys)
    if (!before.closedBreakKeys.has(key) && cached.has(key)) staleKeys.add(key);
  for (const key of before.closedBreakKeys)
    if (!after.closedBreakKeys.has(key) && cached.has(key)) staleKeys.add(key);
  for (const key of boundarySizeEvictions(
    before.inlineBoundaryKey,
    after.inlineBoundaryKey,
    cached
  ) ?? [])
    staleKeys.add(key);
  return staleKeys;
};

const hiddenByFold = (folds: ThreadHistoryFolds, key: RowKey | undefined): boolean =>
  key !== undefined && (folds.foldedRowKeys.has(key) || folds.closedBreakKeys.has(key));

const reheaderedRows = (
  { before, after, measurements, cached, keys, estimateSize }: Options,
  staleKeys: ReadonlySet<RowKey>
) => {
  const oldNeighbors = new Map<RowKey, RowKey | undefined>();
  let above: RowKey | undefined;
  for (const { key, size } of measurements) {
    if (size <= 0 || hiddenByFold(before, key)) continue;
    oldNeighbors.set(key, above);
    above = key;
  }
  const reheaderedKeys = new Set<RowKey>();
  above = undefined;
  keys.forEach((key, index) => {
    if (hiddenByFold(after, key)) return;
    const size = (staleKeys.has(key) ? undefined : cached.get(key)) ?? estimateSize(index);
    if (size <= 0) return;
    const wasAbove = oldNeighbors.get(key);
    // An ordinary prepend can replace a predecessor without changing the header or triggering
    // ResizeObserver. Only discard a stable measurement when a fold hides or reveals its neighbor.
    if (
      oldNeighbors.has(key) &&
      wasAbove !== above &&
      (hiddenByFold(after, wasAbove) || hiddenByFold(before, above))
    )
      reheaderedKeys.add(key);
    above = key;
  });
  return reheaderedKeys;
};

/** Work out which old measurements can survive an automatic history transition. */
export const planThreadHistoryAnchor = (options: Options) => {
  const {
    before,
    after,
    measurements,
    cached,
    keys,
    baseOffset,
    viewportHeight,
    scrollHeight,
    holdOffset,
    anchorSkipLeading,
    prependAnchor,
  } = options;
  const staleKeys = foldSizeEvictions(before, after, cached);
  const reheaderedKeys = reheaderedRows(options, staleKeys);
  for (const key of reheaderedKeys) if (cached.has(key)) staleKeys.add(key);

  const indexes = new Map(keys.map((key, index) => [key, index]));
  const newlyClosed = (key: RowKey) =>
    after.closedBreakKeys.has(key) && !before.closedBreakKeys.has(key);
  const newlyCollapsed = (key: RowKey) =>
    (after.foldedRowKeys.has(key) && !before.foldedRowKeys.has(key)) || newlyClosed(key);
  const collapsing = (key: RowKey) =>
    !indexes.has(key) || after.foldedRowKeys.has(key) || newlyClosed(key);

  // A tall root is reading material; an underfilled stub has no displaced place to recover.
  const underfilled =
    viewportHeight > 0 &&
    scrollHeight <= viewportHeight &&
    (measurements.at(-1)?.end ?? 0) <= viewportHeight + 0.5 &&
    holdOffset === 0;
  let index = options.firstIndex;
  while (
    !underfilled &&
    index < anchorSkipLeading &&
    measurements[index]?.key === keys[index] &&
    (measurements[index + 1]?.start ?? Infinity) < baseOffset + viewportHeight / 2
  )
    index += 1;
  const defaultAnchor = measurements[index];

  let relatedFold = false;
  if (prependAnchor !== undefined && !underfilled && index >= anchorSkipLeading) {
    const prependIndex = measurements.findIndex(({ key }) => key === prependAnchor);
    // A delayed fold can otherwise anchor to the newly inserted rows instead of the reader's
    // original position. Resume the search at that position, not necessarily on the same row.
    for (let i = index; i <= prependIndex; i += 1) {
      if (
        newlyCollapsed(measurements[i]!.key) ||
        (i === prependIndex && (collapsing(prependAnchor) || reheaderedKeys.has(prependAnchor)))
      ) {
        index = prependIndex;
        relatedFold = true;
        break;
      }
    }
  }

  let survivingAnchor: HistoryAnchor | undefined;
  for (; index < measurements.length; index += 1) {
    const { key, start, size } = measurements[index]!;
    if (size <= 0 || collapsing(key)) continue;
    const candidate = {
      key,
      oldIndex: index,
      oldStart: start,
      anchorOffset: baseOffset - start,
      baseOffset,
    };
    if (!reheaderedKeys.has(key)) {
      survivingAnchor = candidate;
      break;
    }
    // If the final answer reheaders with no stable row below it, keep its top as a fallback.
    survivingAnchor ??= candidate;
  }

  const replaceCoreAnchor =
    !!survivingAnchor &&
    (relatedFold ||
      staleKeys.size > 0 ||
      (!!defaultAnchor &&
        (collapsing(defaultAnchor.key) || reheaderedKeys.has(defaultAnchor.key))));
  const prependAnchorKey =
    survivingAnchor && (relatedFold || indexes.get(survivingAnchor.key)! > survivingAnchor.oldIndex)
      ? survivingAnchor.key
      : undefined;
  return { reheaderedKeys, staleKeys, survivingAnchor, replaceCoreAnchor, prependAnchorKey };
};
