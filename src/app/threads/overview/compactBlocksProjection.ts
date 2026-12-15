import type { ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import type { CompactBlockGroup } from './compactBlockGroups';
import { compactFlickBuffer } from './compactFlickBuffer';

const BLOCK_CARDS = 12;
const BUFFER_BLOCKS = 1;

export type CompactBlockRow = string | { key: string; height: number; ids: string[] };

export type CompactBlockProjectionOptions = {
  groups: readonly CompactBlockGroup[];
  target?: string;
  protectedId?: string;
  records?: ReadonlyMap<string, unknown>;
  indexPending?: boolean;
  deferRestore?: boolean;
  peekTarget?: string;
};

type ProjectionState = {
  geometry: {
    heights: ReadonlyMap<string, number>;
    fresh: ReadonlySet<string>;
    visible: readonly string[];
    viewportHeight?: number;
    gap: number;
  };
  saved?: ScrollAnchorSnapshot;
  order?: symbol;
  blank: ReadonlyMap<string, boolean>;
  reachable?: symbol;
  placed: boolean;
  left: boolean;
  allowProbe: boolean;
  gesture?: { id: string };
};

export type CompactBlockMeasurementInputs = {
  records?: ReadonlyMap<string, unknown>;
  indexPending?: boolean;
  index: BlockOrder['index'];
  order: symbol;
  firstUnknownId?: string;
  backSlotKnown: boolean;
  follows: boolean;
  back: boolean;
  placeReady: boolean;
  awaitingPeekWrite: boolean;
  projectedIds: string[];
  spacers: ReadonlyMap<string, string[]>;
  reader: readonly number[];
  needsProbe: boolean;
  windowChanged?: (height: number) => boolean;
};

export type BlockOrder = {
  spans: readonly { key: string; rootIds: readonly string[]; start: number; end: number }[];
  blocks: readonly (readonly string[])[];
  index: ReadonlyMap<string, number>;
  order: symbol;
};

export function describeBlockOrder(
  groups: readonly CompactBlockGroup[],
  previous?: BlockOrder
): BlockOrder {
  if (previous && groups.length === previous.spans.length) {
    let sameArrays = true;
    const equal = groups.every(({ key, rootIds }, i) => {
      const before = previous.spans[i]!;
      if (key !== before.key) return false;
      if (rootIds === before.rootIds) return true;
      sameArrays = false;
      if (rootIds.length !== before.rootIds.length) return false;
      for (let j = 0; j < rootIds.length; j += 1)
        if (rootIds[j] !== before.rootIds[j]) return false;
      return true;
    });
    if (equal) {
      if (sameArrays) return previous;
      // Remember the current array identities so repeated renders don't compare every ID.
      const spans = previous.spans.map((span, i) => ({ ...span, rootIds: groups[i]!.rootIds }));
      return { ...previous, spans };
    }
  }
  const blocks: string[][] = [];
  const index = new Map<string, number>();
  const spans = groups.map(({ key, rootIds }) => {
    const start = blocks.length;
    for (let i = 0; i < rootIds.length; i += BLOCK_CARDS) {
      const block = rootIds.slice(i, i + BLOCK_CARDS);
      block.forEach((id) => index.set(id, blocks.length));
      blocks.push(block);
    }
    return { key, rootIds, start, end: blocks.length };
  });
  // Fresh identity per group-order change, without giant JSON order strings on the JSC heap.
  return { spans, blocks, index, order: Symbol() };
}

// The blocks of `ids`, each buffered alone: with unmeasured blocks between, they can be far.
export const slotsForIds = (index: BlockOrder['index'], ids: readonly string[]) =>
  [...new Set(ids.flatMap((id) => index.get(id) ?? []))].sort((a, b) => a - b);
// Offsets through a block are real once it and its buffer are measured.
const slotIsKnown = (slot: number | undefined, extentComplete: boolean, missing: number) =>
  slot !== undefined && (extentComplete || slot + BUFFER_BLOCKS < missing);

// Measurement keeps `changed` until the next commit. Do not capture the projection's groups
// or rows in its lexical environment.
function makeFlickWindow(
  blocks: BlockOrder['blocks'],
  wanted: readonly number[],
  geometry: ProjectionState['geometry'],
  blank: ProjectionState['blank'],
  records: CompactBlockProjectionOptions['records']
) {
  const { heights, fresh } = geometry;
  const core = new Set(wanted);
  const read = (height: number) => {
    const band = new Set([...core].flatMap((slot) => blocks[slot]!));
    // Buffer each run independently. Keep the adjacent discovery block, but never use extra
    // overscan to discover unknown heights or remeasure a dirty offscreen prefix.
    for (const edge of core) {
      for (const step of [-1, 1]) {
        let remaining = compactFlickBuffer(height);
        for (let slot = edge + step; blocks[slot] && !core.has(slot); slot += step) {
          const block = blocks[slot]!;
          if (slot === edge + step) for (const id of block) band.add(id);
          if (remaining <= 0) break;
          for (
            let row = step < 0 ? block.length - 1 : 0;
            remaining > 0 && block[row];
            row += step
          ) {
            const id = block[row]!;
            const size = heights.get(id);
            if (size === undefined ? blank.get(id) !== !!records?.has(id) : !fresh.has(id)) {
              remaining = 0;
              break;
            }
            // Blank and zero-height cards have no spacer and contribute no scroll extent.
            if (!size) continue;
            band.add(id);
            remaining -= size + geometry.gap;
          }
        }
      }
    }
    return band;
  };
  const ids = read(geometry.viewportHeight ?? 0);
  const changed = (height: number) => {
    const next = read(height);
    return next.size !== ids.size || [...next].some((id) => !ids.has(id));
  };
  return { ids, changed };
}

// Compute readiness before the hook reads layout, then project rows from that snapshot.
export function prepareCompactBlocks(
  state: ProjectionState,
  {
    groups,
    records,
    indexPending,
    deferRestore,
    peekTarget,
    target,
    protectedId,
  }: CompactBlockProjectionOptions,
  { blocks, spans, index, order }: BlockOrder,
  paused: boolean
) {
  const { geometry, saved } = state;
  const { heights, fresh, gap } = geometry;
  const targetId = peekTarget ?? target;
  // A card that drew nothing (no view model) has no height to wait for until its record comes or
  // goes: then it is measured like a new card, so it takes its space wherever the reader is.
  const undiscovered = (id: string) =>
    !heights.has(id) && state.blank.get(id) !== !!records?.has(id);
  const missing = blocks.findIndex((block) => block.some(undiscovered));
  const small = index.size <= 2 * BLOCK_CARDS;
  // A dirty height still occupies space. Only undiscovered space delays placement.
  const extentComplete = missing < 0 || small;
  // One destination places the list: `target` (its caller places it once it is ready), else the
  // saved place, for as long as the anchor memory follows it (`back` until its first write): its
  // cards that are shown stay mounted, also one that joins the order later. Warm ones were in
  // view when the list was left and place at once on their cached heights; cold ones wait for
  // their prefix, and an address's one card, while the index loads, for a native range that
  // reaches it. With none shown, Back waits for cards the index may still bring, then until the
  // layout finds every card down to the saved screen measured (`reachable`, like the range).
  const follows = !!saved?.scrollTop && !state.left;
  const back = follows && !state.placed;
  const savedKeys = saved?.anchors.map(({ key }) => key) ?? [];
  const survivors = savedKeys.filter((id) => index.has(id));
  const backSlot = slotsForIds(index, survivors).at(-1);
  const backSlotKnown = slotIsKnown(backSlot, extentComplete, missing);
  const warm = survivors.some((id) => geometry.visible.includes(id));
  const arriving = indexPending && savedKeys.some((id) => !index.has(id) && !records?.has(id));
  const reached = state.reachable === order;
  const firstUnknownId = backSlot === undefined ? blocks[missing]?.find(undiscovered) : undefined;
  const placeReady =
    !(back && deferRestore) &&
    (!follows ||
      warm ||
      (backSlot === undefined
        ? !back || (!arriving && (extentComplete || reached))
        : backSlotKnown && (!indexPending || savedKeys.length > 1 || reached)));
  const targetSlot = targetId === undefined ? undefined : index.get(targetId);
  const targetReady = slotIsKnown(targetSlot, extentComplete, missing);
  // A room Back peek with an explicit target needs its prefix and a placeable window, not the
  // rest of the extent. A warm peek or forward push can use the geometry it already has.
  const indexedPreview = peekTarget !== undefined && targetSlot !== undefined;
  const previewNeedsLayout = indexedPreview && (!targetReady || !placeReady);
  const awaitingPeekWrite = paused && indexedPreview && back && !warm;
  // Freeze layout discovery, not the row projection. A passive pane can still get a new order.
  const freezeDiscovery = paused && !previewNeedsLayout && !awaitingPeekWrite;
  const project = (liveScrollTop: number | undefined, endHeight: number, focused?: string) => {
    // A new order, and a new mount, is drawn where the list is, or where Back puts it: the block
    // `here`, by the heights there are. The cards that were in view stay mounted wherever they
    // went, so what places the list (the anchor memory, the browser) chooses as among all cards.
    const moved = state.order !== order;
    const seen = moved && !freezeDiscovery ? [] : slotsForIds(index, geometry.visible);
    const offset = (back && placeReady ? saved?.scrollTop : liveScrollTop) ?? 0;
    let here = 0;
    for (let end = 0; offset > 0 && here < blocks.length - 1; here += 1) {
      for (const id of blocks[here]!) end += (heights.get(id) ?? 0) + gap;
      if (end > offset) break;
    }
    let reader = seen.length ? seen : [here];
    if (freezeDiscovery && moved && !reader.includes(here))
      reader = [here, ...reader].sort((a, b) => a - b);
    const held = [...(follows ? survivors : []), ...(moved && state.order ? geometry.visible : [])];
    // Beside them stay the target's block and, for End, the blocks that fill the last screen.
    const wanted = targetReady ? [...reader, targetSlot!] : [...reader];
    for (let slot = blocks.length - 1, room = endHeight; slot >= 0 && room > 0; slot -= 1) {
      wanted.push(slot);
      for (const id of blocks[slot]!) room -= (heights.get(id) ?? 0) + gap;
    }
    const flickWindow = small
      ? undefined
      : makeFlickWindow(blocks, wanted, geometry, state.blank, records);
    // A stale offscreen probe can split a gap and clamp a deep scroll offset in WebKit.
    // Refresh occupied heights at the top, or measure the shells as they enter the window.
    let probe = -1;
    if (!paused || previewNeedsLayout) {
      probe =
        missing >= 0 || reader[0]! > 0
          ? missing
          : blocks.findIndex((block) => block.some((id) => !fresh.has(id)));
    }
    const retained = new Set([focused, protectedId, state.gesture?.id, ...held]);
    const projectedIds: string[] = [];
    const spacers = new Map<string, string[]>();
    const projectedGroups = groups.map((group, i) => {
      const { start, end } = spans[i]!;
      const rows: CompactBlockRow[] = [];
      for (let slot = start; slot < end; slot += 1) {
        // Unknown cards outside the active window wait for their discovery probe.
        const inProbe = state.allowProbe && slot === probe;
        for (const id of blocks[slot]!) {
          const height = heights.get(id);
          if (small || inProbe || flickWindow?.ids.has(id) || retained.has(id)) {
            projectedIds.push(id);
            rows.push(id);
          } else if (height) {
            const tail = rows.at(-1);
            if (tail && typeof tail !== 'string') {
              tail.ids.push(id);
              tail.height += height + gap;
            } else {
              // Keyed by the card before it: React then moves no mounted card around a spacer,
              // which would drop the card's focus and, with it, the place in the list.
              const spacer = { key: `${group.key}:${tail ?? ''}`, height, ids: [id] };
              spacers.set(spacer.key, spacer.ids);
              rows.push(spacer);
            }
          }
        }
      }
      return { group, rows };
    });
    const measurement: CompactBlockMeasurementInputs = {
      records,
      indexPending,
      index,
      order,
      firstUnknownId,
      backSlotKnown,
      follows,
      back,
      placeReady,
      awaitingPeekWrite,
      projectedIds,
      spacers,
      reader,
      needsProbe: !small && probe >= 0,
      windowChanged: flickWindow?.changed,
    };
    return { groups: projectedGroups, measurement };
  };
  return { project, freezeDiscovery, extentComplete, targetReady, canEnd: !small && !paused };
}

export type CompactBlockMeasuredRow = {
  id?: string;
  spacerKeys?: string[];
  top: number;
  bottom: number;
};

export function visibleCompactCardIds(
  measuredRows: readonly CompactBlockMeasuredRow[],
  top: number,
  bottom: number,
  heights: ReadonlyMap<string, number>,
  measuredGap: number
) {
  const visible: string[] = [];
  let low = 0;
  let high = measuredRows.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (measuredRows[middle]!.bottom > top) high = middle;
    else low = middle + 1;
  }
  for (let i = low; i < measuredRows.length; i += 1) {
    const row = measuredRows[i]!;
    if (row.top >= bottom) break;
    if (row.bottom <= top) continue;
    if (row.id !== undefined) {
      if (row.top + (heights.get(row.id) ?? 0) > top) visible.push(row.id);
      continue;
    }
    let edge = row.top;
    for (const key of row.spacerKeys!) {
      if (edge >= bottom) break;
      const next = edge + (heights.get(key) ?? 0);
      if (next > top) visible.push(key);
      edge = next + measuredGap;
    }
  }
  return visible;
}
