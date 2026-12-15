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
  itemCount: number;
  getItemKey: (index: number) => RowKey;
  estimateSize: (index: number) => number;
  firstIndex: number;
  selectedIndex?: number;
  baseOffset: number;
  viewportHeight: number;
  scrollHeight: number;
  holdOffset: number;
  anchorSkipLeading: number;
  prependAnchor?: { key: RowKey; index: number };
};

const sameRowKeySet = (before: ReadonlySet<RowKey>, after: ReadonlySet<RowKey>): boolean => {
  if (before === after) return true;
  if (before.size !== after.size) return false;
  for (const key of before) {
    if (!after.has(key)) return false;
  }
  return true;
};

export const boundarySizeEvictions = (
  { inlineBoundaryKey: before }: ThreadHistoryFolds,
  { inlineBoundaryKey: after }: ThreadHistoryFolds,
  cached: Options['cached']
) => {
  if (before === after) return undefined;
  const staleKeys = new Set<RowKey>();
  for (const key of [before, after]) {
    if (key !== undefined && cached.has(key)) staleKeys.add(key);
  }
  return staleKeys.size ? staleKeys : undefined;
};

const foldSizeEvictions = ({ before, after, cached }: Options, foldsChanged: boolean) => {
  const staleKeys = new Set<RowKey>();
  if (cached.size < after.foldedRowKeys.size) {
    for (const [key, size] of cached) {
      if (size !== 0 && after.foldedRowKeys.has(key)) staleKeys.add(key);
    }
  } else {
    for (const key of after.foldedRowKeys)
      if (cached.has(key) && cached.get(key) !== 0) staleKeys.add(key);
  }
  if (foldsChanged) {
    for (const key of before.foldedRowKeys)
      if (!after.foldedRowKeys.has(key) && cached.get(key) === 0) staleKeys.add(key);
    for (const key of after.closedBreakKeys)
      if (!before.closedBreakKeys.has(key) && cached.has(key)) staleKeys.add(key);
    for (const key of before.closedBreakKeys)
      if (!after.closedBreakKeys.has(key) && cached.has(key)) staleKeys.add(key);
  }
  for (const key of boundarySizeEvictions(before, after, cached) ?? []) staleKeys.add(key);
  return staleKeys;
};

const hiddenByFold = (folds: ThreadHistoryFolds, key: RowKey | undefined): boolean =>
  key !== undefined && (folds.foldedRowKeys.has(key) || folds.closedBreakKeys.has(key));

const reheaderedRows = (
  { before, after, measurements, cached, itemCount, getItemKey, estimateSize }: Options,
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
  for (let index = 0; index < itemCount; index += 1) {
    const key = getItemKey(index);
    if (hiddenByFold(after, key)) continue;
    const size = (staleKeys.has(key) ? undefined : cached.get(key)) ?? estimateSize(index);
    if (size <= 0) continue;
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
  }
  return reheaderedKeys;
};

/** Work out which old measurements can survive an automatic history transition. */
export const planThreadHistoryAnchor = (options: Options) => {
  const {
    before,
    after,
    measurements,
    cached,
    itemCount,
    getItemKey,
    firstIndex,
    selectedIndex,
    baseOffset,
    viewportHeight,
    scrollHeight,
    holdOffset,
    anchorSkipLeading,
    prependAnchor,
  } = options;
  const foldsChanged =
    !sameRowKeySet(before.foldedRowKeys, after.foldedRowKeys) ||
    !sameRowKeySet(before.closedBreakKeys, after.closedBreakKeys);
  const staleKeys = foldSizeEvictions(options, foldsChanged);
  // A tall root is reading material; an underfilled stub has no displaced place to recover.
  const underfilled =
    viewportHeight > 0 &&
    scrollHeight <= viewportHeight &&
    (measurements.at(-1)?.end ?? 0) <= viewportHeight + 0.5 &&
    holdOffset === 0;
  let defaultIndex = selectedIndex ?? firstIndex;
  while (
    selectedIndex === undefined &&
    !underfilled &&
    defaultIndex < itemCount &&
    defaultIndex < anchorSkipLeading &&
    measurements[defaultIndex]?.key === getItemKey(defaultIndex) &&
    (measurements[defaultIndex + 1]?.start ?? Infinity) < baseOffset + viewportHeight / 2
  )
    defaultIndex += 1;
  const defaultAnchor = measurements[defaultIndex];
  // Stable anchors don't need a key index, including pure live appends.
  if (
    !foldsChanged &&
    staleKeys.size === 0 &&
    (prependAnchor === undefined ||
      (prependAnchor.index < itemCount &&
        getItemKey(prependAnchor.index) === prependAnchor.key &&
        !after.foldedRowKeys.has(prependAnchor.key))) &&
    defaultAnchor !== undefined &&
    defaultAnchor.size > 0 &&
    !after.foldedRowKeys.has(defaultAnchor.key) &&
    defaultIndex < itemCount &&
    getItemKey(defaultIndex) === defaultAnchor.key
  )
    return undefined;

  const reheaderedKeys = foldsChanged ? reheaderedRows(options, staleKeys) : new Set<RowKey>();
  for (const key of reheaderedKeys) if (cached.has(key)) staleKeys.add(key);

  const indexes = new Map<RowKey, number>();
  for (let i = 0; i < itemCount; i += 1) indexes.set(getItemKey(i), i);
  const newlyClosed = (key: RowKey) =>
    foldsChanged && after.closedBreakKeys.has(key) && !before.closedBreakKeys.has(key);
  const newlyCollapsed = (key: RowKey) =>
    foldsChanged &&
    ((after.foldedRowKeys.has(key) && !before.foldedRowKeys.has(key)) || newlyClosed(key));
  const collapsing = (key: RowKey) =>
    !indexes.has(key) || after.foldedRowKeys.has(key) || newlyClosed(key);

  let index = defaultIndex;
  let relatedFold = false;
  if (prependAnchor && !underfilled && index >= anchorSkipLeading) {
    const { key: prependKey, index: savedIndex } = prependAnchor;
    const prependIndex =
      measurements[savedIndex]?.key === prependKey
        ? savedIndex
        : measurements.findIndex(({ key }) => key === prependKey);
    // A delayed fold can otherwise anchor to the newly inserted rows instead of the reader's
    // original position. Resume the search at that position, not necessarily on the same row.
    for (let i = index; i <= prependIndex; i += 1) {
      if (
        newlyCollapsed(measurements[i]!.key) ||
        (i === prependIndex && (collapsing(prependKey) || reheaderedKeys.has(prependKey)))
      ) {
        index = prependIndex;
        relatedFold = true;
        break;
      }
    }
  }

  const anchorAt = (oldIndex: number) => {
    const { key, start: oldStart } = measurements[oldIndex]!;
    return {
      key,
      oldIndex,
      newIndex: indexes.get(key)!,
      oldStart,
      anchorOffset: baseOffset - oldStart,
      baseOffset,
    };
  };
  let survivorIndex: number | undefined;
  for (; index < measurements.length; index += 1) {
    const { key, size } = measurements[index]!;
    if (size <= 0 || collapsing(key)) continue;
    if (!reheaderedKeys.has(key)) {
      survivorIndex = index;
      break;
    }
    // If the final answer reheaders with no stable row below it, keep its top as a fallback.
    survivorIndex ??= index;
  }
  const survivingAnchor = survivorIndex === undefined ? undefined : anchorAt(survivorIndex);

  const replaceCoreAnchor =
    !!survivingAnchor &&
    (relatedFold ||
      (selectedIndex !== undefined && survivingAnchor.newIndex !== survivingAnchor.oldIndex) ||
      staleKeys.size > 0 ||
      (!!defaultAnchor &&
        (collapsing(defaultAnchor.key) || reheaderedKeys.has(defaultAnchor.key))));
  const savePrependAnchor =
    !!survivingAnchor && (relatedFold || survivingAnchor.newIndex > survivingAnchor.oldIndex);
  return { reheaderedKeys, staleKeys, survivingAnchor, replaceCoreAnchor, savePrependAnchor };
};
