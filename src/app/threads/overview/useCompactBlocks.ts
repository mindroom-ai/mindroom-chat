import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { measureDeepTracePhase } from '../../diagnostics/deepTrace';
import { usePanePaused } from '../../lib/hooks/usePaneCollapsed';
import { subscribeAppliedTheme } from '../../theme/appliedThemeListeners';
import { scrollAnchorPaddingDelta, type ScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import type { CompactBlockGroup } from './compactBlockGroups';
import {
  describeBlockOrder,
  prepareCompactBlocks,
  slotsForIds,
  visibleCompactCardIds,
  type BlockOrder,
  type CompactBlockMeasuredRow,
  type CompactBlockMeasurementInputs,
  type CompactBlockProjectionOptions,
} from './compactBlocksProjection';

const WIDTH_SETTLE_MS = 80;
const SHELL = '[data-scroll-anchor]';
const HEARD = 'pointerdown pointerup pointercancel dragstart dragend blur wheel keydown'.split(' ');
const defaultRowId = (row: Element) => row.getAttribute('data-scroll-anchor') ?? undefined;
const cardId = (element: Element | null | undefined, getRowId = defaultRowId) => {
  const shell = element?.closest(SHELL);
  return shell ? getRowId(shell) : undefined;
};
type StyleCache = {
  key: string;
  gap: number;
  fontFamily: string;
  fontSize: string;
};
type LayoutSnapshot = {
  inputs: string;
  styleKey: string;
  gap: number;
  rows: CompactBlockMeasuredRow[];
};
type Geometry = {
  heights: Map<string, number>;
  fresh: Set<string>;
  visible: string[];
  viewportHeight?: number;
  gap: number;
  metrics?: string;
  styleCache?: StyleCache;
};
const rooms = new WeakMap<ScrollAnchorMemory, Map<string, Geometry>>();
const fontRevisions = new WeakMap<FontFaceSet, { value: number }>();

const readFontRevision = () => {
  const { fonts } = document as Partial<Document>;
  if (!fonts) return 0;
  const current = fontRevisions.get(fonts);
  if (current) return current.value;
  // One listener per document font set keeps counting even when Activity disconnects every pane.
  const revision = { value: 0 };
  fontRevisions.set(fonts, revision);
  fonts.addEventListener('loadingdone', () => {
    revision.value += 1;
  });
  return revision.value;
};

type Options = CompactBlockProjectionOptions & {
  scrollRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  memory: ScrollAnchorMemory;
  roomId: string;
  getRowId?: (row: Element) => string | undefined;
};

function createBlockState(memory: ScrollAnchorMemory, roomId: string) {
  const empty: Geometry = { heights: new Map(), fresh: new Set(), visible: [], gap: 0 };
  return {
    geometry: rooms.get(memory)?.get(roomId) ?? empty,
    saved: memory.get(roomId),
    order: undefined as symbol | undefined,
    blank: new Map<string, boolean>(),
    reachable: undefined as symbol | undefined,
    placed: false,
    left: false,
    allowProbe: true,
    end: false,
    input: 0,
    onWrite: undefined as (() => void) | undefined,
    measure: undefined as ((reason?: 'scroll' | 'advance' | 'check') => boolean) | undefined,
    wake: undefined as (() => void) | undefined,
    clearResizeTimer: undefined as (() => void) | undefined,
    gesture: undefined as { id: string; pointer?: number } | undefined,
  };
}
type BlockState = ReturnType<typeof createBlockState>;
const nextRevision = (revision: number) => revision + 1;

export function useCompactBlockOrder(groups: readonly CompactBlockGroup[]) {
  const committed = useRef<BlockOrder>(undefined);
  const order = describeBlockOrder(groups, committed.current);
  // An abandoned render must not change what the next render compares against.
  useLayoutEffect(() => {
    committed.current = order;
  }, [order]);
  return order;
}

type LayoutControls = Pick<Options, 'scrollRef' | 'contentRef'> & {
  getRowId: typeof defaultRowId;
  freezeDiscovery: boolean;
  render: () => void;
};

// Keep escaping listeners, measurements and actions in narrow module-scope helpers. In JSC,
// a shared JSLexicalEnvironment can retain sibling captures such as earlier list projections.
function useCompactBlockLifecycle(
  state: BlockState,
  memory: ScrollAnchorMemory,
  roomId: string,
  { scrollRef, contentRef, getRowId, freezeDiscovery, render }: LayoutControls
) {
  const { geometry } = state;
  const savedScrollTopRef = useRef<{ roomId: string; scrollTop: number } | undefined>(undefined);
  const restoredScrollTopRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (freezeDiscovery) return undefined;
    const [view, content] = [scrollRef.current, contentRef.current];
    if (!view || !content || typeof window === 'undefined') return undefined;
    // Heights last with the place to go back to; else for the last eight rooms that mounted.
    const cache = rooms.get(memory) ?? new Map<string, Geometry>();
    cache.delete(roomId);
    rooms.set(memory, cache.set(roomId, geometry));
    const idle = [...cache.keys()].filter((id) => id !== roomId && !memory.get(id)?.scrollTop);
    if (idle.length > 7) cache.delete(idle[0]!);
    let frame = 0;
    let checkLayout = false;
    let observedWidth = content.getBoundingClientRect().width;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const clearResizeTimer = () => {
      clearTimeout(resizeTimer);
      resizeTimer = undefined;
    };
    const schedule = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          const reason = checkLayout ? 'check' : 'advance';
          checkLayout = false;
          if (state.measure?.(reason)) {
            state.allowProbe = true;
            render();
          }
        });
    };
    const scroll = () => {
      if (!state.measure) return;
      clearResizeTimer();
      const isRestoredScroll =
        restoredScrollTopRef.current !== undefined &&
        view.scrollTop === restoredScrollTopRef.current;
      if (isRestoredScroll) {
        restoredScrollTopRef.current = undefined;
      }
      const takeover =
        !isRestoredScroll && !state.placed && !!state.saved?.scrollTop && view.scrollTop !== 0;
      if (takeover) state.placed = state.left = true;
      const wake = takeover || state.end;
      state.end = false;
      if (state.measure() || wake) flushSync(render);
    };
    const onResize = () => {
      if (!state.measure) return;
      checkLayout = true;
      const nextWidth = content.getBoundingClientRect().width;
      if (
        observedWidth > 0 &&
        nextWidth > 0 &&
        (nextWidth !== observedWidth || resizeTimer !== undefined)
      ) {
        observedWidth = nextWidth;
        cancelAnimationFrame(frame);
        frame = 0;
        clearResizeTimer();
        resizeTimer = setTimeout(() => {
          resizeTimer = undefined;
          schedule();
        }, WIDTH_SETTLE_MS);
        return;
      }
      clearResizeTimer();
      observedWidth = nextWidth;
      schedule();
    };
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : undefined;
    // A card that resizes resizes the content.
    for (const node of [view, content]) observer?.observe(node);
    state.wake = schedule;
    state.clearResizeTimer = clearResizeTimer;
    schedule();
    const { fonts } = document;
    const fontsChanged = () => {
      clearResizeTimer();
      checkLayout = true;
      schedule();
    };
    fonts?.addEventListener('loadingdone', fontsChanged);
    const unsubscribeTheme = subscribeAppliedTheme(fontsChanged);
    const track = (event: Event) => {
      const { type, target } = event;
      if (/down|wheel/.test(type)) state.input += 1; // What the reader scrolls with.
      const pointer = (event as Partial<PointerEvent>).pointerId;
      if (type === 'pointerdown' || type === 'dragstart') {
        const id =
          target instanceof Element && content.contains(target) && cardId(target, getRowId);
        if (id) state.gesture = { id, pointer };
      } else if (
        type === 'dragend' ||
        target === window ||
        (pointer !== undefined && pointer === state.gesture?.pointer)
      )
        state.gesture = undefined;
    };
    HEARD.forEach((event) => window.addEventListener(event, track, true));
    view.addEventListener('scroll', scroll, { passive: true });
    return () => {
      state.wake = undefined;
      state.clearResizeTimer = undefined;
      clearResizeTimer();
      observer?.disconnect();
      HEARD.forEach((event) => window.removeEventListener(event, track, true));
      fonts?.removeEventListener('loadingdone', fontsChanged);
      unsubscribeTheme();
      cancelAnimationFrame(frame);
      view.removeEventListener('scroll', scroll);
    };
  }, [contentRef, freezeDiscovery, geometry, getRowId, memory, render, roomId, scrollRef, state]);
  useLayoutEffect(() => {
    const view = scrollRef.current;
    const pending = savedScrollTopRef.current;
    if (view && pending?.roomId === roomId && view.clientHeight > 0) {
      if (view.scrollTop !== pending.scrollTop) {
        view.scrollTop = pending.scrollTop;
        restoredScrollTopRef.current = view.scrollTop;
      }
      savedScrollTopRef.current = undefined;
    }
    return () => {
      geometry.styleCache = undefined;
      // Capture scrollTop before `<Activity mode="hidden">` sets `display: none` (which resets
      // scrollTop to 0 in WebKit); never overwrite from a zero-sized hidden element.
      if (view && view.clientHeight > 0) {
        savedScrollTopRef.current = { roomId, scrollTop: view.scrollTop };
      }
      restoredScrollTopRef.current = undefined;
      state.placed = false;
      state.left = false;
      state.reachable = undefined;
      state.allowProbe = true;
    };
  }, [geometry, roomId, scrollRef, state]);
  const savedTop = savedScrollTopRef.current;
  if (savedTop?.roomId === roomId) return savedTop.scrollTop;
  return freezeDiscovery ? undefined : scrollRef.current?.scrollTop;
}

function useCompactBlockMeasurement(
  state: BlockState,
  { scrollRef, contentRef, getRowId, freezeDiscovery, render }: LayoutControls,
  inputs: CompactBlockMeasurementInputs
) {
  const { geometry, saved } = state;
  const { heights, fresh } = geometry;
  const savedAnchorId = saved?.anchors[0]?.key;
  const { projectedIds, records, indexPending, index, order, spacers } = inputs;
  const { firstUnknownId, backSlotKnown, follows, back, placeReady } = inputs;
  const { awaitingPeekWrite, reader, needsProbe, windowChanged } = inputs;
  const mounted = useRef<string[]>([]);
  const liveIds =
    projectedIds.length === mounted.current.length &&
    projectedIds.every((id, i) => id === mounted.current[i])
      ? mounted.current
      : projectedIds;
  const liveIdSet = useMemo(() => new Set(liveIds), [liveIds]);
  useLayoutEffect(() => {
    mounted.current = liveIds;
    if (freezeDiscovery) {
      state.end = false;
      // Check computed styles on return, but keep offscreen heights fresh if metrics match.
      geometry.styleCache = undefined;
      return undefined;
    }
    const [view, content] = [scrollRef.current, contentRef.current];
    if (!view || !content || typeof window === 'undefined') return undefined;
    // Mounting a probe can trigger another commit before the next frame.
    state.allowProbe = false;
    if (records && !indexPending)
      for (const kept of [heights, fresh])
        for (const id of kept.keys()) if (!records.has(id) && !index.has(id)) kept.delete(id);
    // The view shows a spacer, or the saved place came into reach: the next render is before
    // the paint, not on a frame.
    let hole = false;
    let measuredTop: number | undefined;
    let snapshot: LayoutSnapshot | undefined;
    let savedAnchorTop: number | undefined;
    let firstUnknownTop: number | undefined;
    const scanLayout = (inputs: string, styleKey: string, width: number, fontKey: string) => {
      let styleCache = geometry.styleCache;
      if (!styleCache || styleCache.key !== styleKey) {
        const style = getComputedStyle(content);
        styleCache = {
          key: styleKey,
          gap: Number.parseFloat(style.rowGap) || 0,
          fontFamily: style.fontFamily,
          fontSize: style.fontSize,
        };
        geometry.styleCache = styleCache;
      }
      const measuredGap = styleCache.gap;
      const metrics = `${width}|${styleCache.fontFamily}|${styleCache.fontSize}|${measuredGap}|${fontKey}`;
      let changed = metrics !== geometry.metrics;
      if (changed) fresh.clear();
      const { top } = view.getBoundingClientRect();
      const scrollTop = view.scrollTop;
      measuredTop = scrollTop;
      Object.assign(geometry, { metrics, gap: measuredGap });
      for (const id of liveIds) fresh.add(id);
      savedAnchorTop = undefined;
      firstUnknownTop = undefined;
      // An inert copy animates a card's leave: it is not the card.
      const rowsNow = `${SHELL}:not([inert]), [data-compact-spacer]`;
      const measuredRows: LayoutSnapshot['rows'] = [];
      for (const row of content.querySelectorAll<HTMLElement>(rowsNow)) {
        const rect = row.getBoundingClientRect();
        const at = scrollTop + rect.top - top;
        const bottom = scrollTop + rect.bottom - top;
        const id = row.hasAttribute('data-scroll-anchor') ? getRowId(row) : undefined;
        if (id !== undefined) {
          // A mounted card's height is in no spacer: only a discovered one changes the rows.
          if (!heights.has(id)) changed = true;
          heights.set(id, rect.height);
          if (id === savedAnchorId) savedAnchorTop = at;
          if (id === firstUnknownId) firstUnknownTop = at;
          measuredRows.push({ id, top: at, bottom });
        } else {
          const spacerKeys = spacers.get(row.dataset.compactSpacer ?? '');
          if (spacerKeys) measuredRows.push({ spacerKeys, top: at, bottom });
        }
      }
      for (const id of liveIds) if (!heights.has(id)) state.blank.set(id, !!records?.has(id));
      snapshot = { inputs, styleKey, gap: measuredGap, rows: measuredRows };
      return changed;
    };
    const layout = (clientHeight: number, changed: boolean) => {
      const { rows: measuredRows, gap: measuredGap } = snapshot!;
      const top = measuredTop!;
      const bottom = top + clientHeight;
      const visible = visibleCompactCardIds(measuredRows, top, bottom, heights, measuredGap);
      // The saved place and how far the list reaches, in scroll pixels.
      const goal =
        savedAnchorTop === undefined || !follows || placeReady
          ? (saved?.scrollTop ?? 0)
          : savedAnchorTop -
            (saved?.anchors[0]?.offset ?? 0) -
            scrollAnchorPaddingDelta(view, saved);
      const reach =
        firstUnknownTop === undefined
          ? backSlotKnown
            ? view.scrollHeight - clientHeight + 1
            : -Infinity
          : firstUnknownTop - clientHeight;
      hole = follows && !placeReady && state.reachable !== order && goal <= reach;
      if (hole) state.reachable = order;
      if (back && !state.placed) return changed || hole;
      if (visible.length) geometry.visible = visible;
      state.order = order;
      hole = hole || visible.some((id) => !liveIdSet.has(id));
      // A Back placed or retired since this render is dropped by the next one.
      if (changed || hole || back) return true;
      return !!visible.length && `${slotsForIds(index, visible)}` !== `${reader}`;
    };
    let canMeasure = false;
    let pending = needsProbe;
    const runLayout = (reason?: 'scroll' | 'check') =>
      measureDeepTracePhase('compactBlocks.layout', () => {
        const { width, height } = content.getBoundingClientRect();
        const clientHeight = view.clientHeight;
        const fontRevision = readFontRevision();
        const inputs = `${width}|${height}|${clientHeight}`;
        const root = document.documentElement;
        // Mono can change a code block's wrap without changing the list's computed family.
        const fontKey = `${fontRevision}|${root.style.getPropertyValue('--font-body')}|${root.style.getPropertyValue('--font-mono')}`;
        const styleKey = `${fontKey}|${root.style.fontSize}|${root.className}|${content.className}|${content.style.fontSize}|${content.style.fontFamily}|${content.style.rowGap}`;
        const valid = snapshot?.inputs === inputs && snapshot.styleKey === styleKey;
        // ResizeObserver also reports size changes the commit just measured, including probes.
        if (reason === 'check' && valid) return false;
        canMeasure = width > 0 && clientHeight > 0;
        if (!canMeasure) {
          snapshot = undefined;
          return false;
        }
        let discovered = false;
        if (reason === 'scroll' && valid) measuredTop = view.scrollTop;
        else {
          discovered = scanLayout(inputs, styleKey, width, fontKey);
          geometry.viewportHeight = clientHeight;
          discovered ||= windowChanged?.(clientHeight) === true;
        }
        const changed = layout(clientHeight, discovered);
        pending ||= changed;
        return changed;
      });
    runLayout();
    const hasWork = () => canMeasure && (pending || (back && state.placed));
    state.onWrite = () => {
      // Measure the first cold peek write even if clamping kept scrollTop unchanged, then freeze
      // with the band that is actually visible.
      const firstColdPeekWrite = awaitingPeekWrite && state.placed;
      if (
        (firstColdPeekWrite || view.scrollTop !== measuredTop) &&
        runLayout() &&
        (firstColdPeekWrite || hole)
      )
        render();
      else if (hasWork()) state.wake?.();
    };
    state.measure = (reason = 'scroll') => {
      if (reason === 'scroll') return runLayout(reason);
      state.end = false;
      // Advance from the last pass; only an external invalidation needs fresh geometry.
      if (reason === 'check') runLayout(reason);
      return hasWork();
    };
    if (hole) render();
    else if (hasWork() || (back && placeReady)) state.wake?.();
    return () => {
      state.onWrite = undefined;
      state.measure = undefined;
    };
  });
  return liveIds;
}

function blockActions(state: BlockState, render: () => void, canEnd: boolean, back: boolean) {
  // The scrollbar's End reads the extent once the last screen is mounted and measured: cached
  // heights that a width or font change left stale are not the list's end. The second render
  // counts with the first's heights. Not while the extent is still discovered (a render grows
  // it), nor for a small list, all mounted. An End that scrolls nothing ends with the next frame.
  const prepareEnd = () => {
    if (!canEnd) return;
    state.clearResizeTimer?.();
    state.end = true;
    flushSync(render);
    flushSync(render);
    state.wake?.();
  };
  // Retires a waiting Back with a real state update so React commits `placeReady` before any
  // bailed-out render can observe the mutated progress flags without running layout effects.
  const retireBack = () => {
    state.placed = state.left = true;
    if (back) render();
  };
  return { prepareEnd, retireBack };
}

export function useCompactBlocks(options: Options) {
  const { groups, scrollRef, contentRef, memory, roomId } = options;
  const { getRowId = defaultRowId } = options;
  const paused = usePanePaused();
  const state = useMemo(() => createBlockState(memory, roomId), [memory, roomId]);
  if (!state.placed) {
    const latestSaved = memory.get(roomId);
    if (latestSaved) state.saved = latestSaved;
  }
  const [, render] = useReducer(nextRevision, 0);
  const order = useCompactBlockOrder(groups);
  const { project, freezeDiscovery, extentComplete, targetReady, canEnd } = prepareCompactBlocks(
    state,
    options,
    order,
    paused
  );
  const controls = { scrollRef, contentRef, getRowId, freezeDiscovery, render };
  const liveScrollTop = useCompactBlockLifecycle(state, memory, roomId, controls);
  const active = contentRef.current?.ownerDocument?.activeElement;
  const focused =
    active && contentRef.current?.contains(active) ? cardId(active, getRowId) : undefined;
  const endHeight = state.end && !freezeDiscovery ? (scrollRef.current?.clientHeight ?? 0) : 0;
  const { groups: projectedGroups, measurement } = project(liveScrollTop, endHeight, focused);
  const liveIds = useCompactBlockMeasurement(state, controls, measurement);
  const { placeReady, back } = measurement;
  return {
    groups: projectedGroups,
    liveIds,
    extentComplete,
    placeReady,
    targetReady,
    ...blockActions(state, render, canEnd, back),
    progress: state,
  };
}
