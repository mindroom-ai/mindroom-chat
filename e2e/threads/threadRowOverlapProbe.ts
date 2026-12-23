import type { ReactVirtualizer } from '@tanstack/react-virtual';
import type { TimelineListLedger } from '../../src/app/timeline/TimelineViewport';

type Virtualizer = ReactVirtualizer<HTMLDivElement, Element>;
type PrivateVirtualizer = {
  isIndexInRange: (index: number) => boolean;
  shouldMeasureDuringScroll: (index: number) => boolean;
  _measureElement: (node: Element, index: number, entry?: ResizeObserverEntry) => void;
  _holdOffset?: number;
  scrollState: unknown;
  observer: { observe: (node: Element) => void; unobserve: (node: Element) => void };
};
type Fiber = {
  key: string | null;
  return: Fiber | null;
  alternate: Fiber | null;
  stateNode: { current?: Fiber } | null;
  memoizedProps?: { list?: TimelineListLedger };
};
export type OverlapWindow = Window & { overlapProbe: ReturnType<typeof installOverlapProbe> };

type NativeDelivery = {
  deliver: (entries: ResizeObserverEntry[]) => void;
  entries: ResizeObserverEntry[];
};
type ObserverGate = { pending: NativeDelivery[]; capture: boolean };
type InstrumentedWindow = Window & { overlapObserverGate: ObserverGate };

// Preserve Chromium's entries. The controlled experiment can hold and release the original
// observer callback; no synthetic entry or height is passed to the virtualizer.
export function installObserverGate() {
  const gate: ObserverGate = { pending: [], capture: false };
  Object.assign(window, { overlapObserverGate: gate });
  const Native = window.ResizeObserver;
  window.ResizeObserver = class extends Native {
    constructor(callback: ResizeObserverCallback) {
      super((entries, observer) => {
        if (
          gate.capture &&
          entries.some(({ target }) =>
            target.matches('[data-timeline-rows][data-thread-count] > [data-index]')
          )
        ) {
          gate.pending.push({ entries, deliver: (selected) => callback(selected, observer) });
        } else callback(entries, observer);
      });
    }
  };
}

// Like recordRide in fastScrollCoverageFixture, find the real list from its host fiber.
// The measurement methods are delegated unchanged; no extra measurement is delivered.
export function installOverlapProbe(mode: string) {
  const rows = document.querySelector<HTMLElement>('[data-timeline-rows][data-thread-count]');
  const host = (element: Element) => {
    const prop = Object.keys(element).find((name) => name.startsWith('__reactFiber$'));
    return prop ? (element as unknown as Record<string, Fiber>)[prop] : undefined;
  };
  let fiber = rows && host(rows);
  while (fiber && !fiber.memoizedProps?.list?.virtualizer) fiber = fiber.return;
  if (!rows || !fiber) throw new Error('Thread virtualizer not mounted');
  const viewport = fiber;
  const list = () => {
    let root = viewport;
    while (root.return) root = root.return;
    return (root.stateNode?.current === root ? viewport : viewport.alternate)?.memoizedProps?.list;
  };
  const v = list()?.virtualizer;
  if (!v) throw new Error('No committed virtualizer');
  const core = v as unknown as PrivateVirtualizer;
  const log: Record<string, unknown>[] = [];
  const push = (entry: Record<string, unknown>) =>
    log.push({ ms: Math.round(performance.now()), ...entry });
  const optionIds = new WeakMap<Virtualizer['options'], { id: number; committed: boolean }>();
  let id = 0;
  const domKey = (node: Element) => host(node)?.return?.key;
  let armed = false;
  let attempted = false;
  let lastCommit = 0;
  const gate = (window as unknown as InstrumentedWindow).overlapObserverGate;
  const setOptions = v.setOptions;
  v.setOptions = (opts) => {
    const info = { id: ++id, committed: false };
    setOptions(opts);
    optionIds.set(v.options, info);
    push({
      kind: 'options',
      id: info.id,
      info,
      count: opts.count,
      domCount: Number(rows.dataset.threadCount),
      keys: Array.from({ length: opts.count }, (_, index) => v.options.getItemKey(index)),
    });
    if (!armed || attempted || mode === 'natural' || opts.count >= Number(rows.dataset.threadCount))
      return;
    attempted = true;
    // Keep the actual old DOM and new render-time options live at the same time. Release
    // the whole browser batch, without changing any entries or writing cache/geometry.
    const pending = gate.pending.splice(0);
    gate.capture = false;
    const deliveryContext = { count: v.options.count, scrollState: core.scrollState };

    push({
      kind: 'yield',
      id: info.id,
      ...deliveryContext,
      keys: pending.flatMap(({ entries }) => entries.map(({ target }) => domKey(target))),
    });
    queueMicrotask(() => {
      push({ kind: 'deliver', id: info.id, currentId: optionIds.get(v.options)?.id });
      for (const { deliver, entries } of pending) deliver(entries);
    });
    // Model one yielded render. Keep its options live until the observer callback has run.
    throw new Promise<void>((done) => window.setTimeout(done, 160));
  };
  const update = v._willUpdate;
  v._willUpdate = () => {
    const opts = optionIds.get(v.options);
    if (opts) opts.committed = true;
    const live = list();
    push({
      kind: 'commit',
      id: opts?.id,
      count: v.options.count,
      domCount: Number(rows.dataset.threadCount),
      held: live?.ledger.rowReportHoldActive?.(),
      heightHeld: live?.heldLayout.listHeightHeld,
      mounts: live?.heldLayout.virtualItems.length,
      hold: core._holdOffset,
    });
    update();
    lastCommit = performance.now();
    if (armed) push({ kind: 'committed-layout', id: opts?.id, snapshot: snapshot() });
  };
  const indexFromElement = v.indexFromElement;
  let pendingNode: Element | undefined;
  v.indexFromElement = (node) => {
    pendingNode = node;
    return indexFromElement(node);
  };
  const inRange = core.isIndexInRange;
  core.isIndexInRange = (index) => {
    const result = inRange(index);
    if (!result && pendingNode?.isConnected) {
      push({
        kind: 'drop',
        index,
        domKey: domKey(pendingNode),
        count: v.options.count,
        ...optionIds.get(v.options),
        source: new Error().stack?.split('\n')[2]?.trim(),
      });
    }
    pendingNode = undefined;
    return result;
  };
  const measureDuringScroll = core.shouldMeasureDuringScroll;
  core.shouldMeasureDuringScroll = (index) => {
    const allowed = measureDuringScroll(index);
    if (!allowed) push({ kind: 'skip-scroll', index, ...optionIds.get(v.options) });
    return allowed;
  };
  const measure = core._measureElement;
  let report: Record<string, unknown> | undefined;
  core._measureElement = (node, index, entry) => {
    const key = v.options.getItemKey(index);
    const previous = report;
    if (entry) {
      report = {
        domCount: Number(rows.dataset.threadCount),
        optionCount: v.options.count,
        scrollHeight: v.scrollElement?.scrollHeight,
        kind: 'observer',
        index,
        domKey: domKey(node),
        key,
        ...optionIds.get(v.options),
        reportSize: entry.borderBoxSize[0]?.blockSize,
        cacheBefore: v.itemSizeCache.get(key),
      };
      push(report);
    }
    try {
      measure(node, index, entry);
    } finally {
      report = previous;
    }
  };
  const resize = v.resizeItem;
  v.resizeItem = (index, size) => {
    const key = inRange(index) ? v.options.getItemKey(index) : undefined;
    const before = key === undefined ? undefined : v.itemSizeCache.get(key);
    resize(index, size);
    const after = key === undefined ? undefined : v.itemSizeCache.get(key);
    if (report || before !== after)
      push({
        kind: 'resize',
        index,
        key,
        size,
        before,
        after,
        domKey: report?.domKey,
        ...optionIds.get(v.options),
        source: report ? 'observer' : new Error().stack?.split('\n')[2]?.trim(),
      });
  };
  const snapshot = () => {
    const scroller = v.scrollElement;
    const round = (num: number) => Math.round(num * 100) / 100;
    const tiles = [...rows.querySelectorAll<HTMLElement>(':scope > [data-index]')].map((node) => {
      const { top, height } = node.getBoundingClientRect();
      const index = Number(node.dataset.index);
      const key = domKey(node);
      return {
        index,
        key,
        top: round(top),
        height: round(height),
        model: v.measurementsCache[index]?.size,
        cache: key ? v.itemSizeCache.get(key) : undefined,
        break: Boolean(node.querySelector('[data-turn-break]')),
      };
    });
    return {
      mounted: rows.isConnected,
      count: Number(rows.dataset.threadCount),
      optionCount: v.options.count,
      scrollTop: scroller?.scrollTop,
      scrollHeight: scroller?.scrollHeight,
      sizer: rows.style.height,
      tiles,
      held: list()?.ledger.rowReportHoldActive?.(),
      heightHeld: list()?.heldLayout.listHeightHeld,
      overlaps: tiles.flatMap((tile, i) => {
        const next = tiles[i + 1];
        const overlap = next && round(tile.top + tile.height - next.top);
        return overlap !== undefined && overlap > 1 ? [{ tile, next, overlap }] : [];
      }),
    };
  };
  const settle = async () => {
    const deadline = performance.now() + 15_000;
    let previous = snapshot();
    let unchanged = performance.now();
    while (performance.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 100));
      const next = snapshot();
      if (JSON.stringify(previous) !== JSON.stringify(next)) unchanged = performance.now();
      if (performance.now() - Math.max(lastCommit, unchanged) >= 1_000) return next;
      previous = next;
    }
    throw new Error('Thread did not settle');
  };
  const probe = {
    arm: async () => {
      await settle();
      if (mode !== 'natural') {
        gate.capture = true;
        for (const row of rows.querySelectorAll(':scope > [data-index]')) {
          core.observer.unobserve(row);
          core.observer.observe(row);
        }
        const deadline = performance.now() + 2500;
        while (!gate.pending.length && performance.now() < deadline) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!gate.pending.length)
          throw new Error('Chromium did not deliver initial row observations');
      }
      if (mode === 'control') {
        gate.capture = false;
        for (const { deliver, entries } of gate.pending.splice(0)) deliver(entries);
      }
      armed = true;
      push({
        kind: 'mark',
        label: 'before jump',
        snapshot: snapshot(),
        pending: gate.pending.flatMap(({ entries }) => entries.map(({ target }) => domKey(target))),
      });
    },
    warmEnd: () => {
      const scroller = v.scrollElement;
      if (!scroller) throw new Error('Thread scroller not mounted');
      scroller.scrollTop = scroller.scrollHeight;
    },
    settle,
    snapshot,
    result: () => ({ snapshot: snapshot(), log }),
  };
  Object.assign(window, { overlapProbe: probe });
  return probe;
}
