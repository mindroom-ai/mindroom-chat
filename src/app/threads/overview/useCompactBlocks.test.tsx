// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { Activity, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PaneCollapsedContext, PassivePeekContext } from '../../lib/hooks/usePaneCollapsed';
import type { ThreadRecord } from '../../event-store/threads/types';
import { applyAppTheme } from '../../theme/appliedTheme';
import { LightTheme, resolveDeploymentThemes } from '../../theme/useTheme';
import {
  captureScrollAnchors,
  type ScrollAnchorMemory,
  type ScrollAnchorSnapshot,
  useScrollAnchorMemory,
} from '../../ui/scrollAnchorMemory';
import {
  clearCompactLayoutOverrides,
  stubCompactLayout,
  tickFrames as tick,
} from './compactBlocks.test.shared';
import type { CompactBlockGroup } from './compactBlockGroups';
import { takeCompactFocusRequest } from './compactFocusRequest';
import { useCompactBlocks } from './useCompactBlocks';

const ids = Array.from({ length: 96 }, (_, i) => `$row${i}`);
const gap = 4.25;
const clientHeight = 480;
let width = 390;
let fontSize = 16;
const grown = new Set<string>();
const height = (id: string) =>
  grown.has(id)
    ? 300
    : ((Number(id.slice(4)) % 2 === 0 ? 81.25 : 109.5) * (width < 390 ? 1.5 : 1) * fontSize) / 16;
const getHeight = (row: HTMLElement) =>
  row.dataset.scrollAnchor === undefined
    ? Number.parseFloat(row.style.height) || 0
    : height(row.dataset.scrollAnchor) * (row.hasAttribute('inert') ? 0.96 : 1);

const cardGroup = (rootIds: string[]): CompactBlockGroup[] => [{ key: 'cards', rootIds }];
const shortTailGroups = [
  { key: 'working', rootIds: ids.slice(0, 94) },
  { key: 'later', rootIds: ids.slice(94, 95) },
  { key: 'done', rootIds: ids.slice(95) },
];

type Props = {
  memory?: ScrollAnchorMemory;
  shown?: readonly CompactBlockGroup[];
  records?: ReadonlyMap<string, ThreadRecord>;
  protectedId?: string;
  indexPending?: boolean;
  peekTarget?: string;
  restoreAnchors?: boolean;
  rowGap?: number;
  onIds?: (ids: string[]) => void;
  onEnd?: (prepareEnd?: () => void) => void;
  roomId?: string;
  blank?: (id: string) => boolean;
  projection?: Parameters<typeof useCompactBlocks>[0]['projection'];
  onReady?: (snapshot: ScrollAnchorSnapshot) => void;
  renderCard?: (id: string) => ReactNode;
};

function List(props: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const memory: ScrollAnchorMemory = props.memory ?? new Map();
  const roomId = props.roomId ?? '!room';
  const block = useCompactBlocks({
    ...props,
    memory,
    groups: props.shown ?? cardGroup(ids),
    roomId,
    scrollRef,
    contentRef,
  });
  useScrollAnchorMemory({
    memory,
    memoryKey: roomId,
    scrollRef,
    contentRef,
    progress: block.progress,
    namedAfterFallback: block.namedAfterFallback,
    ready: props.restoreAnchors === true && block.placeReady,
  });
  useEffect(() => {
    if (block.placeReady && block.progress.placed && scrollRef.current)
      props.onReady?.(captureScrollAnchors(scrollRef.current));
  });
  props.onIds?.(block.liveIds);
  props.onEnd?.(block.prepareEnd);
  const rows = block.groups.flatMap((group) => group.rows);
  return (
    <div ref={scrollRef} data-view="" data-sized={block.extentSized} data-ready={block.placeReady}>
      <div ref={contentRef} style={{ rowGap: props.rowGap ?? gap, fontSize }}>
        {rows.map((row) =>
          // eslint-disable-next-line no-nested-ternary
          typeof row === 'string' && props.blank?.(row) ? null : typeof row === 'string' ? (
            (props.renderCard?.(row) ?? (
              <button key={row} type="button" data-scroll-anchor={row}>
                {row}
              </button>
            ))
          ) : (
            <div
              key={`spacer:${row.key}`}
              data-compact-spacer={row.key}
              style={{ height: row.height }}
            />
          )
        )}
      </div>
    </div>
  );
}

let layout: ReturnType<typeof stubCompactLayout>;
const mount = (props: Props = {}) => {
  const memory = props.memory ?? new Map();
  const base = { ...props, memory };
  const rendered = render(<List {...base} />);
  const view = rendered.container.querySelector<HTMLElement>('[data-view]')!;
  return {
    view,
    memory,
    unmount: rendered.unmount,
    rerender: (next: Props = {}) => rendered.rerender(<List {...base} {...next} />),
  };
};
const anchor = (root: ParentNode, id: string) =>
  root.querySelector<HTMLElement>(`[data-scroll-anchor="${id}"]`);
const spacerHeight = (root: ParentNode) =>
  [...root.querySelectorAll<HTMLElement>('[data-compact-spacer]')].reduce(
    (sum, el) => sum + Number.parseFloat(el.style.height),
    0
  );

const visibleSpacerKeys = (view: HTMLElement) => {
  const { top, bottom } = view.getBoundingClientRect();
  return [...view.querySelectorAll<HTMLElement>('[data-compact-spacer]')]
    .filter((spacer) => {
      const rect = spacer.getBoundingClientRect();
      return Math.min(rect.bottom, bottom) > Math.max(rect.top, top);
    })
    .map((spacer) => spacer.dataset.compactSpacer);
};

const setupLayout = (
  options: { gap?: number; clampScrollTop?: boolean; rowHeight?: typeof getHeight } = {}
) =>
  stubCompactLayout({
    viewAttr: 'data-view',
    width: () => width,
    clientHeight,
    gap,
    rowHeight: getHeight,
    ...options,
  });

beforeEach(() => {
  width = 390;
  fontSize = 16;
  grown.clear();
  vi.useFakeTimers();
  layout = setupLayout();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearCompactLayoutOverrides();
});

it('reaches distant cards without mounting untouched offscreen history', () => {
  layout = setupLayout({ clampScrollTop: true });
  const seen = new Set<string>();
  const { view } = mount({
    projection: { cardHeight: 100, hasCard: () => true },
    onIds: (live) => live.forEach((id) => seen.add(id)),
  });
  tick(12);
  expect(seen.has('$row48')).toBe(false);
  expect(view.dataset.sized).toBe('true');
  expect(visibleSpacerKeys(view)).toEqual([]);

  layout.scroll(view, 6000);
  expect(anchor(view, '$row60')).not.toBeNull();
  expect(visibleSpacerKeys(view)).toEqual([]);

  layout.scroll(view, view.scrollHeight);
  expect(anchor(view, '$row95')).not.toBeNull();
  expect(visibleSpacerKeys(view)).toEqual([]);

  layout.scroll(view, 0);
  expect(anchor(view, '$row0')).not.toBeNull();
  expect(visibleSpacerKeys(view)).toEqual([]);
});

it('records first heights without rerendering a stable estimated window', () => {
  const estimateHeight = 125;
  const onIds = vi.fn();
  const { view } = mount({
    projection: { cardHeight: estimateHeight, hasCard: () => true },
    onIds,
    shown: cardGroup(ids),
  });
  tick(2);
  const spacer = view.querySelector<HTMLElement>('[data-compact-spacer]')!;
  const initialHeight = spacerHeight(view);
  const newlyMeasured = ids.slice(36, 72);
  onIds.mockClear();

  layout.scroll(view, spacer.getBoundingClientRect().top + 24 * (estimateHeight + gap) + 150);
  tick(3);
  expect(visibleSpacerKeys(view)).toEqual([]);
  expect(onIds).toHaveBeenCalledExactlyOnceWith(newlyMeasured);

  layout.scroll(view, 0);
  expect(anchor(view, '$row48')).toBeNull();
  const measuredDelta = newlyMeasured.reduce((delta, id) => delta + height(id) - estimateHeight, 0);
  expect(spacerHeight(view)).toBeCloseTo(initialHeight + measuredDelta);
});

it('expands the estimated buffer when measuring a short block reveals more fresh rows', () => {
  const onIds = vi.fn();
  const shown = [
    { key: 'first', rootIds: ids.slice(0, 24) },
    { key: 'short', rootIds: ids.slice(24, 25) },
    { key: 'rest', rootIds: ids.slice(25) },
  ];
  const { view } = mount({ shown, projection: { cardHeight: 100, hasCard: () => true }, onIds });
  tick(2);
  const next = view.querySelector<HTMLElement>('[data-compact-spacer="short:"]')!;
  onIds.mockClear();

  layout.scroll(view, next.getBoundingClientRect().top + 100 + gap + 150);
  tick(3);
  expect(onIds.mock.calls[0]?.[0]).not.toContain('$row23');
  expect(anchor(view, '$row23')).not.toBeNull();
  expect(visibleSpacerKeys(view)).toEqual([]);
});

it('waits for pending saved rooms, then uses the surviving card after filters settle', () => {
  layout = setupLayout({ clampScrollTop: true });
  const key = '$row72';
  const second = '$row73';
  const records = new Map(ids.map((id) => [id, {} as ThreadRecord]));
  const memory = new Map([
    [
      '!room',
      {
        scrollTop: 7100,
        anchors: [
          { key, offset: 20 },
          { key: second, offset: 105.5 },
        ],
      },
    ],
  ]);
  let eligible = false;
  const hasCard = (id: string) => (id !== key && id !== second) || eligible;
  const ready = vi.fn<(snapshot: ScrollAnchorSnapshot) => void>();
  const { view, rerender } = mount({
    blank: (id) => !hasCard(id),
    projection: { cardHeight: 100, hasCard },
    indexPending: true,
    memory,
    records,
    restoreAnchors: true,
    onReady: ready,
  });
  tick(12);
  expect(view.scrollTop).toBe(0);
  expect(view.dataset.ready).toBe('false');
  expect(ready).not.toHaveBeenCalled();
  expect(anchor(view, key)).toBeNull();

  eligible = true;
  // The first saved card is filtered, even though its record still exists.
  rerender({ indexPending: false, shown: cardGroup(ids.filter((id) => id !== key)) });
  expect(ready.mock.calls[0]?.[0].anchors).toContainEqual({ key: second, offset: 105.5 });
  expect(anchor(view, second)?.getBoundingClientRect().top).toBeCloseTo(105.5);
  expect(visibleSpacerKeys(view)).toEqual([]);
});

it.each([false, true])(
  'follows an ordinal fallback until a name arrives (reader scroll: %s)',
  (scroll) => {
    layout = setupLayout({ clampScrollTop: true });
    const key = '$row36';
    const short = '$row72';
    const next = '$row73';
    const initial = ids.filter((id) => id !== key);
    const shown = cardGroup(initial);
    const hasCard = (id: string) => id !== short;
    const memory = new Map([
      [
        '!room',
        {
          scrollTop: 5555,
          anchors: [
            { key: '$removed', index: -1, offset: 0 },
            { key, index: 71, offset: -250 },
          ],
        },
      ],
    ]);
    const { view, rerender } = mount({
      shown,
      blank: (id) => !hasCard(id),
      memory,
      projection: { cardHeight: 96, hasCard },
      indexPending: true,
      restoreAnchors: true,
    });
    tick(6);
    expect(view.scrollTop).toBe(0);
    rerender({ indexPending: false });
    tick(6);
    expect(anchor(view, short)).toBeNull();
    expect(anchor(view, next)?.getBoundingClientRect().top).toBeCloseTo(1 - height(next));

    // Moving the ordinal by prepending a row must not change the chosen card.
    const prepended = ['$row100', ...initial];
    rerender({ indexPending: false, shown: cardGroup(prepended) });
    layout.resize();
    tick(4);
    expect(anchor(view, next)?.getBoundingClientRect().top).toBeCloseTo(1 - height(next));
    if (scroll) layout.scroll(view, view.scrollTop + 40);
    const beforeArrival = view.scrollTop;
    prepended.splice(15, 0, key);
    rerender({ indexPending: false, shown: cardGroup([...prepended]) });
    tick(6);
    if (scroll) expect(view.scrollTop).toBe(beforeArrival);
    else expect(anchor(view, key)?.getBoundingClientRect().top).toBeCloseTo(-250);
  }
);

it('clamps an ordinal beyond the catalogue to its last drawable card', () => {
  layout = setupLayout({ clampScrollTop: true });
  const hasCard = (id: string) => id !== ids.at(-1);
  const { view } = mount({
    blank: (id) => !hasCard(id),
    projection: { cardHeight: 96, hasCard },
    restoreAnchors: true,
    memory: new Map([
      [
        '!room',
        {
          scrollTop: 3500,
          anchors: [{ key: '$gone', offset: 0, index: 6000 }],
        },
      ],
    ]),
  });
  tick(6);
  expect(view.scrollTop).toBeCloseTo(view.scrollHeight - view.clientHeight);
  expect(anchor(view, '$row94')).not.toBeNull();
  expect(anchor(view, '$row0')).toBeNull();
});

it('places the oldest cold Back window from saved rows, not from the old pixel in estimates', () => {
  layout = setupLayout({ clampScrollTop: true });
  fontSize = 8;
  const history = Array.from({ length: 5040 }, (_, i) => `$row${i}`);
  const first = 5028;
  const anchors = [
    { key: history[first]!, offset: -15 },
    { key: history[first + 1]!, offset: height(history[first]!) + gap - 15 },
  ];
  const scrollTop = history.slice(0, first).reduce((top, id) => top + height(id) + gap, 15);
  const ready = vi.fn<(snapshot: ScrollAnchorSnapshot) => void>();
  const { view } = mount({
    shown: cardGroup(history),
    projection: { cardHeight: 140, hasCard: () => true },
    memory: new Map([['!room', { scrollTop, anchors }]]),
    restoreAnchors: true,
    onReady: ready,
  });
  for (let frame = 0; frame < 4 && view.dataset.ready === 'false'; frame += 1) {
    expect(view.scrollTop).toBe(0);
    tick(1);
  }
  expect(ready.mock.calls[0]?.[0].anchors.slice(0, 2)).toEqual(anchors);
  expect(captureScrollAnchors(view).anchors.slice(0, 2)).toEqual(anchors);
  layout.scroll(view, view.scrollTop);
  layout.resize();
  tick(2);
  expect(captureScrollAnchors(view).anchors.slice(0, 2)).toEqual(anchors);
  expect(visibleSpacerKeys(view)).toEqual([]);
});

it.each([
  { disruption: 'reversed across blocks', start: 96, count: 2, move: [1], to: 48 },
  { disruption: 'separated within a block', start: 61, count: 2, move: [0], to: 60 },
  { disruption: 'two tied pairs in different groups', start: 96, count: 4, move: [2, 3], to: 52 },
])(
  'lets exact geometry decide legacy cold Back with anchors $disruption',
  ({ start, count, move, to }) => {
    const history = Array.from({ length: 240 }, (_, i) => `$row${i}`);
    const savedIds = history.slice(start, start + count);
    const moved = move.map((i) => savedIds[i]!);
    const reordered = history.filter((id) => !moved.includes(id));
    reordered.splice(to, 0, ...moved);
    const rowHeight = 40;
    const anchorHeight = clientHeight / count;
    layout = setupLayout({
      gap: 0,
      clampScrollTop: true,
      rowHeight: (row) => {
        const id = row.dataset.scrollAnchor;
        if (id === undefined) return getHeight(row);
        return savedIds.includes(id) ? anchorHeight : rowHeight;
      },
    });
    const anchors = savedIds.map((key, i) => ({ key, offset: i * anchorHeight }));
    const stationary = anchors.filter(({ key }) => !moved.includes(key));
    const onReady = vi.fn<(snapshot: ScrollAnchorSnapshot) => void>();
    const { view } = mount({
      shown: [
        { key: 'early', rootIds: reordered.slice(0, 72) },
        { key: 'late', rootIds: reordered.slice(72) },
      ],
      rowGap: 0,
      projection: { cardHeight: 100, hasCard: () => true },
      memory: new Map([['!room', { scrollTop: start * rowHeight, anchors }]]),
      restoreAnchors: true,
      onReady,
    });
    tick(14);
    const firstPlacement = onReady.mock.calls[0]?.[0];
    expect(firstPlacement?.anchors).toEqual(expect.arrayContaining(stationary));
    expect(view.dataset.sized).toBe('true');
    expect(view.scrollHeight).toBeGreaterThan((history.length - count) * rowHeight + clientHeight);
    expect(view.scrollTop).toBe(firstPlacement?.scrollTop);
    layout.resize();
    tick(3);
    expect(view.scrollTop).toBe(firstPlacement?.scrollTop);
    expect(captureScrollAnchors(view).anchors).toEqual(expect.arrayContaining(stationary));
  }
);

const endTail = ids.slice(60);
const endGroups = [
  ...cardGroup(ids.slice(0, 60)),
  ...endTail.map((id) => ({ key: id, rootIds: [id] })),
];

it.each([
  { input: 'scrollbar', tailHeight: 10 },
  { input: 'scrollbar', tailHeight: 250 },
  { input: 'native', tailHeight: 10 },
  { input: 'native', tailHeight: 250 },
  { input: 'stale tail', tailHeight: 250 },
  { input: 'unmeasured overscan', tailHeight: 250 },
  { input: 'native during width resize', tailHeight: 250 },
  { input: 'native during font change', tailHeight: 250 },
])(
  'handles $input at the provisional end of groups with $tailHeight px cards',
  ({ input, tailHeight }) => {
    let extra = 0;
    layout = setupLayout({
      gap: 0,
      clampScrollTop: true,
      rowHeight: (row) => {
        const id = row.dataset.scrollAnchor;
        return endTail.includes(id ?? '')
          ? tailHeight * (width < 390 ? 1.5 : 1) + (id === '$row95' ? extra : 0)
          : getHeight(row);
      },
    });
    let end: (() => void) | undefined;
    const missingOverscan = input === 'unmeasured overscan';
    const { view, rerender } = mount({
      shown: missingOverscan ? endGroups.filter(({ key }) => key !== '$row93') : endGroups,
      rowGap: 0,
      projection: { cardHeight: 100, hasCard: () => true },
      onEnd: (prepare) => {
        end = prepare;
      },
    });
    tick(2);
    expect(anchor(view, '$row95')).toBeNull();
    if (input === 'stale tail' || missingOverscan) {
      act(end!);
      view.scrollTop = view.scrollHeight;
      layout.scroll(view, view.scrollTop);
      expect(anchor(view, '$row95')?.getBoundingClientRect().bottom).toBe(clientHeight);
      layout.scroll(view, 0);
      if (missingOverscan) rerender({ shown: endGroups });
      else {
        width = 320;
        layout.resize();
        tick(8);
      }
      expect(anchor(view, '$row95')).toBeNull();
      expect(anchor(view, '$row93')).toBeNull();
    }
    if (input === 'scrollbar') act(end!);
    if (input === 'native during width resize') {
      width = 320;
      layout.resize();
    }
    if (input === 'native during font change') {
      fontSize = 20;
      (view.firstElementChild as HTMLElement).style.fontSize = `${fontSize}px`;
    }
    // Simulate the browser's native scroll write and event, without preparing End first.
    view.scrollTop = view.scrollHeight;
    layout.scroll(view, view.scrollTop);
    expect(view.scrollTop + view.clientHeight).toBeCloseTo(view.scrollHeight);
    expect(anchor(view, '$row95')?.getBoundingClientRect().bottom).toBeCloseTo(clientHeight);
    expect(visibleSpacerKeys(view)).toEqual([]);
    const bottom = view.scrollTop;
    extra = 75;
    layout.resize();
    layout.scroll(view, bottom);
    tick(2);
    expect(view.scrollTop).toBe(bottom);
    expect(view.scrollHeight - view.clientHeight).toBeGreaterThan(bottom);
    layout.scroll(view, view.scrollTop - clientHeight / 2);
    expect(visibleSpacerKeys(view)).toEqual([]);
    expect(captureScrollAnchors(view).anchors.length).toBeGreaterThan(0);
  }
);

it.each(['takeover', 'typing'])('does not follow the provisional end during %s', (input) => {
  layout = setupLayout({
    gap: 0,
    clampScrollTop: true,
    rowHeight: (row) => (endTail.includes(row.dataset.scrollAnchor ?? '') ? 250 : getHeight(row)),
  });
  const takingOver = input === 'takeover';
  const { view } = mount({
    shown: endGroups,
    rowGap: 0,
    projection: { cardHeight: 100, hasCard: () => true },
    indexPending: takingOver,
    memory: takingOver
      ? new Map([['!room', { scrollTop: 7200, anchors: [{ key: '$pending', offset: 0 }] }]])
      : undefined,
  });
  tick(2);
  expect(anchor(view, '$row95')).toBeNull();
  if (takingOver) expect(view.dataset.ready).toBe('false');
  else {
    const editor = view.appendChild(document.createElement('textarea'));
    editor.focus();
  }
  // Simulate the browser's native scroll write and event, without preparing End first.
  view.scrollTop = view.scrollHeight;
  const requested = view.scrollTop;
  layout.scroll(view, requested);
  expect(view.scrollTop).toBe(requested);
  expect(view.scrollHeight - view.clientHeight).toBeGreaterThan(requested);
});

it('measures the last screen on End immediately after the viewport shrinks', () => {
  const liveHeight = 1100;
  let viewport = 1400;
  layout = stubCompactLayout({
    viewAttr: 'data-view',
    clientHeight: liveHeight,
    clampScrollTop: true,
    rowHeight: (row) => {
      const id = row.dataset.scrollAnchor;
      if (!id) return getHeight(row);
      return Number(id.slice(4)) < 83 ? 130 : 70;
    },
  });
  // Only the first layout uses the old clientHeight; the simulated End clamps to the new one.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => viewport);
  let end: (() => void) | undefined;
  const { view } = mount({
    shown: [
      ...cardGroup(ids.slice(0, 83)),
      { key: 'one', rootIds: ids.slice(83, 84) },
      { key: 'last', rootIds: ids.slice(84) },
    ],
    rowGap: 0,
    projection: { cardHeight: 96, hasCard: () => true },
    onEnd: (prepare) => {
      end = prepare;
    },
  });
  tick(2);
  expect(anchor(view, '$row82')).toBeNull();
  viewport = liveHeight;
  act(end!);
  view.scrollTop = view.scrollHeight;
  expect(visibleSpacerKeys(view)).toEqual([]);
  expect(anchor(view, '$row82')).not.toBeNull();
});

it('measures in blocks, slides without detaching staying cards, and remounts evicted rows without shifting', () => {
  const { view } = mount();
  expect(view.dataset.sized).toBe('false');
  tick(12);
  expect(view.dataset.sized).toBe('true');
  expect(anchor(view, '$row60')).toBeNull();

  const stays = anchor(view, '$row12');
  expect(view.firstElementChild?.firstElementChild?.hasAttribute('data-scroll-anchor')).toBe(true);
  const observer = new MutationObserver(() => {});
  observer.observe(view.firstElementChild!, { childList: true });
  layout.scroll(view, 15 * 199.25);
  expect(view.firstElementChild?.firstElementChild?.hasAttribute('data-compact-spacer')).toBe(true);
  expect(anchor(view, '$row12')).toBe(stays);
  expect(
    observer
      .takeRecords()
      .flatMap((r) => [...r.removedNodes])
      .filter((n) => n.isConnected)
  ).toEqual([]);
  observer.disconnect();

  const around = (key: string, top: number) => {
    layout.scroll(view, top);
    expect(anchor(view, key)!.getBoundingClientRect().top).toBe(0);
    expect(view.scrollTop).toBe(top);
  };
  around('$row60', 30 * 199.25);
  const space = view.querySelector('[data-compact-spacer="cards:"]');
  expect(space).not.toBeNull();
  act(() => {
    layout.resize();
    vi.advanceTimersByTime(17);
  });
  around('$row24', 12 * 199.25);
  expect(view.querySelector('[data-compact-spacer="cards:"]')).toBe(space);
  around('$row0', 0);
  expect(anchor(view, '$row60')).toBeNull();
});

it.each([-1, 1])(
  'covers two viewports before scroll delivery across a sparse group (%s)',
  (dir) => {
    fontSize = dir < 0 ? 16 : 9;
    const fullBlocks = ids.slice(0, 36);
    const sparse = ids.slice(36, 38);
    const shown = [
      { key: 'working', rootIds: dir < 0 ? [...fullBlocks, ...sparse] : fullBlocks },
      { key: 'collapsed', rootIds: [] },
      ...(dir < 0 ? [] : [{ key: 'later', rootIds: sparse }]),
      { key: 'done', rootIds: ids.slice(38) },
    ];
    const blank = (id: string) => id === '$row37';
    const { view } = mount({ shown, blank });
    tick(12);
    expect(view.dataset.sized).toBe('true');
    const boundary = shown[0]!.rootIds.reduce(
      (top, id) => top + (blank(id) ? 0 : height(id) + gap),
      0
    );
    const top = boundary + (dir < 0 ? 12 : -clientHeight - 1);
    layout.scroll(view, top);
    expect(visibleSpacerKeys(view)).toEqual([]);
    expect(view.querySelectorAll('[data-scroll-anchor]').length).toBeLessThanOrEqual(60);

    view.scrollTop = top + dir * 2 * clientHeight;
    expect(visibleSpacerKeys(view)).toEqual([]);
  }
);

it('only admits the next offscreen probe on a frame, even when the parent rerenders', () => {
  const { view, rerender } = mount();
  for (const id of ['$row24', '$row36']) {
    for (let i = 0; i < 3; i += 1) {
      rerender();
      expect(anchor(view, id)).toBeNull();
    }
    tick(1);
    expect(anchor(view, id)).not.toBeNull();
  }
  tick(12);
  expect(view.dataset.sized).toBe('true');
});

it('discovers hundreds of cards without a commit and passive-effect update loop', () => {
  const cards = Array.from({ length: 720 }, (_, i) => `$row${i}`);
  const shown = cardGroup(cards);
  const memory: ScrollAnchorMemory = new Map();
  let mounts = 0;
  function Card({ id, onMount }: { id: string; onMount: () => void }) {
    const [, setElement] = useState<HTMLButtonElement | null>(null);
    useEffect(onMount, [onMount]);
    return <button type="button" data-scroll-anchor={id} ref={setElement} />;
  }
  function Parent() {
    const [, bump] = useState(0);
    const onMount = useCallback(() => {
      mounts += 1;
      bump((n) => n + 1);
    }, []);
    return (
      <List
        memory={memory}
        shown={shown}
        renderCard={(id) => <Card key={id} id={id} onMount={onMount} />}
      />
    );
  }

  const { container } = render(<Parent />);
  const view = container.querySelector<HTMLElement>('[data-view]')!;
  expect(mounts).toBe(24);
  for (let i = 0; i < cards.length / 12 && view.dataset.sized !== 'true'; i += 1) {
    const before = mounts;
    tick(1);
    expect(mounts - before).toBeLessThanOrEqual(12);
  }
  expect(view.dataset.sized).toBe('true');
  expect(mounts).toBe(cards.length);
});

it.each(['width', 'font'] as const)(
  'remeasures evicted cards on a %s change without shrinking or probing above a deep reader',
  (kind) => {
    const onIds = vi.fn();
    const { view, rerender } = mount({ onIds });
    tick(12);
    expect(spacerHeight(view)).toBe(7168.75);
    if (kind === 'width') {
      const rendersBeforeResize = onIds.mock.calls.length;
      for (const nextWidth of [370, 350, 330, 320]) {
        width = nextWidth;
        layout.resize();
        tick(2);
        expect(onIds.mock.calls.length).toBe(rendersBeforeResize);
        expect(spacerHeight(view)).toBe(7168.75);
      }
    } else {
      fontSize = 24;
      rerender();
      expect(spacerHeight(view)).toBe(7168.75);
    }
    for (let frame = 0; frame < 12; frame += 1) {
      if (kind === 'font') rerender();
      tick(1);
    }
    // Exact 10602.25px serializes to 6 significant digits (10602.3px) in jsdom 31 CSSOM.
    expect(spacerHeight(view)).toBe(10602.3);
    if (kind === 'font') {
      layout.scroll(view, 30 * 199.25 * 1.5);
      expect(anchor(view, '$row0')).toBeNull();
      fontSize = 20;
      rerender();
      tick(1);
      expect(anchor(view, '$row0')).toBeNull();
    }
  }
);

it('handles partial-index restores: retention on clamp, non-wheel takeover, and small-index readiness', () => {
  const id = '$row23';
  const clamped = mount({
    memory: new Map([['!room', { scrollTop: 1, anchors: [{ key: id, offset: 160 }] }]]),
    shown: cardGroup(ids.slice(0, 24)),
    indexPending: true,
  });
  Object.defineProperty(clamped.view, 'scrollHeight', { configurable: true, value: 1130 });
  clamped.view.scrollTop = 650;
  Object.defineProperty(clamped.view, 'scrollHeight', { value: 1180 });
  tick(1);
  clamped.rerender({ shown: cardGroup([...ids.filter((r) => r !== id), id]) });
  expect(anchor(clamped.view, '$row23')).not.toBeNull();
  expect(anchor(clamped.view, '$row6')).not.toBeNull();
  clamped.unmount();

  const taken = mount({
    memory: new Map([['!room', { scrollTop: 3400, anchors: [{ key: '$row38', offset: 160 }] }]]),
    shown: cardGroup(ids.slice(0, 40)),
  });
  tick(6);
  layout.scroll(taken.view, 3400);
  layout.scroll(taken.view, 0);
  expect(anchor(taken.view, '$row0')).not.toBeNull();
  taken.unmount();

  const extent = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1030);
  const small = mount({
    memory: new Map([['!room', { scrollTop: 1, anchors: [{ key: '$row10', offset: 160 }] }]]),
    shown: cardGroup(ids.slice(0, 11)),
    indexPending: true,
  });
  expect(small.view.dataset.ready).toBe('false');
  extent.mockReturnValue(2020);
  small.rerender({ shown: cardGroup(ids.slice(0, 21)) });
  expect(small.view.dataset.ready).toBe('true');
});

it('bounds two distant runs, ignores no-op scrolls, and settles when empty', () => {
  const onIds = vi.fn();
  const distant = mount({
    memory: new Map([['!room', { scrollTop: 1, anchors: [{ key: '$row95', offset: 160 }] }]]),
    onIds,
  });
  expect(anchor(distant.view, '$row95')).not.toBeNull();
  layout.scroll(distant.view, 24 * (199.25 / 2) - 200);
  tick(12);
  expect(Math.max(...onIds.mock.calls.map((c) => (c[0] as string[]).length))).toBeLessThanOrEqual(
    72
  );
  distant.unmount();

  onIds.mockClear();
  const idle = mount({ onIds });
  tick(2);
  expect(idle.view.dataset.sized).toBe('false');
  const before = onIds.mock.calls.length;
  for (const top of [1, 2, 3]) layout.scroll(idle.view, top);
  expect(onIds.mock.calls.length).toBe(before);
  tick(12);
  expect(idle.view.dataset.sized).toBe('true');
  idle.unmount();

  onIds.mockClear();
  mount({ shown: cardGroup([]), onIds });
  tick(3);
  const renders = onIds.mock.calls.length;
  tick(6);
  expect(onIds.mock.calls.length).toBe(renders);
});

it('keeps 8 idle rooms plus saved-Back rooms, and ignores thrown-away renders', () => {
  const memory: ScrollAnchorMemory = new Map();
  const visit = (roomId: string) => {
    const r = mount({ memory, roomId });
    const warm = r.view.dataset.sized;
    tick(12);
    r.unmount();
    return warm;
  };
  const deep = mount({ memory, roomId: '!deep' });
  tick(12);
  layout.scroll(deep.view, 30 * 199.25);
  deep.unmount();
  memory.set('!deep', { scrollTop: 30 * 199.25, anchors: [{ key: '$row60', offset: 0 }] });

  for (let room = 0; room < 8; room += 1) expect(visit(`!room${room}`)).toBe('false');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  expect(() =>
    mount({
      memory,
      roomId: '!ninth',
      onIds: () => {
        throw new Error('thrown');
      },
    })
  ).toThrow();
  expect(visit('!room0')).toBe('true');
  expect(visit('!room8')).toBe('false');
  expect(visit('!room8')).toBe('true');
  expect(visit('!room1')).toBe('false');

  const back = mount({ memory, roomId: '!deep' });
  expect(back.view.dataset.ready).toBe('true');
  expect(back.view.dataset.sized).toBe('true');
  expect(anchor(back.view, '$row60')).not.toBeNull();
});

it('handles late blank-card models, ignores rebuilt records, and bounds bulk arrival', () => {
  const records = () => new Map(ids.map((id) => [id, {} as ThreadRecord]));
  const onIds = vi.fn();
  const rebuilt = mount({ blank: (id) => id === '$row60', records: records(), onIds });
  tick(12);
  expect(rebuilt.view.dataset.sized).toBe('true');
  rebuilt.rerender({ records: records() });
  expect(rebuilt.view.dataset.sized).toBe('true');
  expect(onIds.mock.lastCall?.[0]).not.toContain('$row60');
  rebuilt.unmount();

  const bulk = mount({ blank: () => true });
  tick(12);
  expect(bulk.view.dataset.sized).toBe('true');
  bulk.rerender({ blank: undefined, records: records() });
  expect(bulk.view.querySelectorAll('[data-scroll-anchor]').length).toBeLessThanOrEqual(36);
  tick(12);
  expect(bulk.view.dataset.sized).toBe('true');
  expect(bulk.view.querySelectorAll('[data-scroll-anchor]').length).toBeLessThanOrEqual(36);
  const extent = ([...bulk.view.firstElementChild!.children] as HTMLElement[]).reduce(
    (s, r) => s + getHeight(r) + gap,
    0
  );
  expect(extent).toBeCloseTo(ids.reduce((s, id) => s + height(id) + gap, 0));
  expect(anchor(bulk.view, '$row60')).toBeNull();
});

it('keeps observer, liveIds, and spacer stable on index refreshes, and rediscovers removed IDs', () => {
  const id = '$row80';
  const record = { status: { isUnread: true } } as ThreadRecord;
  const records = new Map([[id, record]]);
  const onIds = vi.fn();
  const { view, rerender } = mount({ records, onIds });
  tick(12);
  const lastIds = onIds.mock.lastCall?.[0];
  const measuredObservers = layout.observers;
  const spacer = view.querySelector('[data-compact-spacer]');
  rerender({
    records: new Map([[id, { ...record, status: { ...record.status, isUnread: false } }]]),
  });
  expect(onIds.mock.lastCall?.[0]).toBe(lastIds);
  expect(layout.observers).toBe(measuredObservers);
  expect(view.dataset.sized).toBe('true');
  expect(anchor(view, id)).toBeNull();
  expect(view.querySelector('[data-compact-spacer]')).toBe(spacer);

  const filtered = cardGroup(ids.filter((key) => key !== id));
  rerender({ records, shown: filtered });
  rerender({ records, shown: cardGroup(ids) });
  expect(view.dataset.sized).toBe('true');
  rerender({ records: new Map(), shown: filtered });
  rerender({ records, shown: cardGroup(ids) });
  expect(view.dataset.sized).toBe('false');
  tick(2);
  expect(view.dataset.sized).toBe('true');
});

it('parks discovery and preserves extent while hidden, and ignores inert leave copies', () => {
  const onIds = vi.fn();
  const { view, rerender } = mount({ onIds });
  tick(2);
  width = 0;
  layout.resize();
  tick(2);
  const renders = onIds.mock.calls.length;
  tick(30);
  expect(onIds.mock.calls.length).toBe(renders);
  expect(view.dataset.sized).toBe('false');

  width = 390;
  layout.resize();
  tick(12);
  expect(view.dataset.sized).toBe('true');
  const measured = spacerHeight(view);
  width = 0;
  layout.resize();
  tick(12);
  rerender();
  expect(spacerHeight(view)).toBe(measured);
  width = 390;
  layout.resize();
  tick(12);
  expect(spacerHeight(view)).toBe(measured);

  const copy = document.createElement('div');
  copy.setAttribute('inert', '');
  copy.dataset.scrollAnchor = '$row60';
  view.firstElementChild!.append(copy);
  layout.resize();
  tick(2);
  copy.remove();
  rerender();
  expect(spacerHeight(view)).toBe(measured);
});

it('spaces resized mounted cards without extra renders, and places warm Back over stale font heights', () => {
  const onIds = vi.fn();
  const { view, memory, unmount } = mount({ onIds });
  tick(12);
  const renders = onIds.mock.calls.length;
  grown.add('$row3');
  layout.resize();
  tick(3);
  expect(onIds.mock.calls.length).toBe(renders);
  layout.scroll(view, 30 * 199.25 + 300 - height('$row1'));
  const first = ids.slice(0, 48).reduce((sum, id) => sum + height(id) + gap, -gap);
  expect(view.querySelector<HTMLElement>('[data-compact-spacer="cards:"]')?.style.height).toBe(
    `${first}px`
  );
  unmount();

  memory.set('!room', { scrollTop: 30 * 199.25, anchors: [{ key: '$row60', offset: 0 }] });
  fontSize = 24;
  const warm = mount({ memory });
  expect(warm.view.dataset.ready).toBe('true');
  expect(anchor(warm.view, '$row60')).not.toBeNull();
});

it('prepares the full last screen on End across short sections, releases on scroll/idle, and skips small lists', () => {
  let prepareEnd: (() => void) | undefined;
  const onEnd = (prepare?: () => void) => {
    prepareEnd = prepare;
  };
  const grouped = mount({ shown: shortTailGroups, onEnd });
  expect(prepareEnd).toBeUndefined();
  tick(14);
  layout.scroll(grouped.view, 20 * 199.25);
  width = 320;
  layout.resize();
  tick(2);
  expect(anchor(grouped.view, '$row95')).toBeNull();
  act(prepareEnd!);
  const mounted = [...grouped.view.querySelectorAll<HTMLElement>('[data-scroll-anchor]')].map(
    (r) => r.dataset.scrollAnchor
  );
  expect(mounted.slice(-24)).toEqual(ids.slice(72));
  expect(anchor(grouped.view, '$row95')?.nextElementSibling).toBeNull();
  layout.scroll(grouped.view, 20 * 199.25 + 1);
  expect(anchor(grouped.view, '$row95')).toBeNull();
  act(prepareEnd!);
  const extent = () =>
    [...grouped.view.querySelectorAll<HTMLElement>('[data-view] > div > *')].reduce(
      (s, r) => s + getHeight(r) + gap,
      -gap
    );
  const prepared = extent();
  layout.scroll(grouped.view, prepared - clientHeight);
  expect(extent()).toBe(prepared);
  grouped.unmount();

  width = 390;
  const filtered = mount({ shown: cardGroup(ids.slice(0, 60)), onEnd });
  tick(12);
  layout.scroll(filtered.view, 30 * 199.25 - clientHeight);
  act(prepareEnd!);
  tick(1);
  filtered.rerender({ shown: cardGroup(ids) });
  expect(anchor(filtered.view, '$row59')).not.toBeNull();
  expect(anchor(filtered.view, '$row95')).toBeNull();
  filtered.unmount();

  const onIds = vi.fn();
  mount({ shown: cardGroup(ids.slice(0, 20)), onIds, onEnd });
  tick(3);
  const renders = onIds.mock.calls.length;
  act(prepareEnd!);
  expect(onIds.mock.calls.length).toBe(renders);
});

it('retains pressed, menu-protected, and dragged cards outside the window', () => {
  const { view, rerender } = mount();
  tick(12);
  const pointer = (el: Element, type: string) => {
    const event = new Event(type, { bubbles: true });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    el.dispatchEvent(event);
  };
  const pressed = anchor(view, '$row0')!;
  pointer(pressed, 'pointerdown');
  layout.scroll(view, 6000);
  expect(pressed.isConnected).toBe(true);
  rerender({ protectedId: '$row0' });
  pointer(pressed, 'pointercancel');
  expect(pressed.isConnected).toBe(true);
  rerender({ protectedId: undefined });
  expect(pressed.isConnected).toBe(false);

  layout.scroll(view, 0);
  const dragged = anchor(view, '$row0')!;
  dragged.dispatchEvent(new Event('dragstart', { bubbles: true }));
  pointer(dragged, 'pointercancel');
  layout.scroll(view, 6000);
  expect(dragged.isConnected).toBe(true);
  dragged.dispatchEvent(new Event('dragend', { bubbles: true }));
  layout.scroll(view, 4300);
  expect(dragged.isConnected).toBe(false);
});

it('caches getComputedStyle and reads view.scrollTop once per scroll pass when font and gap are unchanged', () => {
  const { view } = mount();
  tick(12);
  const computedSpy = vi.spyOn(window, 'getComputedStyle');
  const rectSpy = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  let scrollTopReads = 0;
  let currentTop = view.scrollTop;
  Object.defineProperty(view, 'scrollTop', {
    configurable: true,
    get() {
      scrollTopReads += 1;
      return currentTop;
    },
    set(value: number) {
      currentTop = value;
    },
  });

  const content = view.firstElementChild!;
  const query = vi.spyOn(content, 'querySelectorAll');
  computedSpy.mockClear();
  rectSpy.mockClear();
  const rectsBefore = rectSpy.mock.calls.length;
  scrollTopReads = 0;
  layout.scroll(view, 240);
  const rectsDuringScroll = rectSpy.mock.calls.length - rectsBefore;
  expect(computedSpy).not.toHaveBeenCalled();
  expect(query).not.toHaveBeenCalled();
  expect(rectSpy.mock.contexts).toEqual([content]);
  // stubCompactLayout reads scrollTop on content rects too; keep the outer reads bounded.
  expect(scrollTopReads - rectsDuringScroll).toBeLessThanOrEqual(2);
  computedSpy.mockRestore();
});

it('advances probes from commit measurements and remeasures after a real resize', () => {
  const { view } = mount();
  const rects = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  rects.mockClear();
  // An observer may report the size of the DOM that the commit already measured.
  layout.resize();
  tick(1);
  expect(rects.mock.contexts.filter((node) => node === view)).toHaveLength(1);
  expect(anchor(view, '$row24')).not.toBeNull();

  width = 320;
  layout.resize();
  tick(2);
  expect(rects.mock.contexts.filter((node) => node === view)).toHaveLength(1);
  tick(14);
  expect(view.dataset.sized).toBe('true');
  expect(spacerHeight(view)).toBe(10602.3);
});

it('cancels pending measurement while collapsed and catches up on current rows and geometry', () => {
  const memory: ScrollAnchorMemory = new Map();
  const tree = (collapsed: boolean, cards = ids) => (
    <PaneCollapsedContext.Provider value={collapsed}>
      <List memory={memory} shown={cardGroup(cards)} />
    </PaneCollapsedContext.Provider>
  );
  const { container, rerender } = render(tree(false));
  const view = container.querySelector<HTMLElement>('[data-view]')!;
  const rects = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  expect(view.dataset.sized).toBe('false');
  rects.mockClear();
  rerender(tree(true));
  width = 320;
  const cards = ids.filter((id) => id !== '$row2');
  rerender(tree(true, cards));
  layout.resize();
  tick(12);
  expect(rects).not.toHaveBeenCalled();
  expect(view.dataset.sized).toBe('false');

  rerender(tree(false, cards));
  expect(rects.mock.contexts).toContain(view);
  tick(12);
  expect(view.dataset.sized).toBe('true');
  const top = cards.slice(0, 59).reduce((sum, id) => sum + height(id) + gap, 0);
  layout.scroll(view, top);
  expect(anchor(view, '$row60')?.getBoundingClientRect().top).toBeCloseTo(0, 0);
});

it('remeasures offscreen code when the custom mono stack changes without changing the theme ID', () => {
  const custom = (mono: string) =>
    resolveDeploymentThemes({ customTheme: { fonts: { mono } } }).customTheme;
  const initial = custom('Consolas');
  const refreshed = custom('Menlo');
  if (!initial || !refreshed) throw new Error('Expected valid custom themes');
  applyAppTheme(initial);
  const { view, unmount } = mount();
  try {
    tick(12);
    const extent = spacerHeight(view);
    const originalHeight = height('$row60');
    expect(anchor(view, '$row60')).toBeNull();
    grown.add('$row60'); // The local font changes the height only of this offscreen card.
    applyAppTheme(refreshed);
    tick(12);
    expect(spacerHeight(view)).toBe(extent + height('$row60') - originalHeight);
  } finally {
    unmount();
    applyAppTheme(LightTheme);
  }
});

it.each(['paused', 'hidden'] as const)(
  'remeasures a font loaded while %s only on return',
  (mode) => {
    const fonts = new EventTarget();
    const original = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    try {
      const memory: ScrollAnchorMemory = new Map();
      const tree = (phase: 'active' | 'paused' | 'hidden') => (
        <Activity mode={phase === 'hidden' ? 'hidden' : 'visible'}>
          <PassivePeekContext.Provider value={phase !== 'active'}>
            <List memory={memory} />
          </PassivePeekContext.Provider>
        </Activity>
      );
      const { container, rerender } = render(tree('active'));
      const view = container.querySelector<HTMLElement>('[data-view]')!;
      tick(12);
      const extent = spacerHeight(view);
      const originalHeight = height('$row60');
      expect(anchor(view, '$row60')).toBeNull();
      rerender(tree(mode));

      const rects = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
      rects.mockClear();
      grown.add('$row60'); // A font loaded without changing the computed font family or size.
      fonts.dispatchEvent(new Event('loadingdone'));
      tick(6);
      expect(rects).not.toHaveBeenCalled();
      expect(spacerHeight(view)).toBe(extent);

      rerender(tree('active'));
      tick(12);
      expect(spacerHeight(view)).toBe(extent + height('$row60') - originalHeight);
    } finally {
      if (original) Object.defineProperty(document, 'fonts', original);
      else Reflect.deleteProperty(document, 'fonts');
    }
  }
);

it('shows the new first card on a passive Back peek when the list was left at the top', () => {
  const memory: ScrollAnchorMemory = new Map();
  const tree = (phase: 'active' | 'hidden' | 'peek', cards = ids) => (
    <Activity mode={phase === 'hidden' ? 'hidden' : 'visible'}>
      <PassivePeekContext.Provider value={phase !== 'active'}>
        <List memory={memory} shown={cardGroup(cards)} restoreAnchors />
      </PassivePeekContext.Provider>
    </Activity>
  );
  const { container, rerender } = render(tree('active'));
  const view = container.querySelector<HTMLElement>('[data-view]')!;
  tick(12);
  expect(view.dataset.sized).toBe('true');

  rerender(tree('hidden'));
  const reordered = [...ids.slice(-24), ...ids.slice(0, -24)];
  rerender(tree('hidden', reordered));
  const rects = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  rects.mockClear();
  rerender(tree('peek', reordered));

  const firstCard = () =>
    view.firstElementChild?.firstElementChild?.getAttribute('data-scroll-anchor');
  expect(view.scrollTop).toBe(0);
  expect(firstCard()).toBe('$row72');
  rerender(tree('peek', reordered));
  expect(firstCard()).toBe('$row72');
  tick(3);
  // Anchor restoration can read the view and cards, but only Compact measures the content.
  expect(rects.mock.contexts).not.toContain(view.firstElementChild);
});

it('shows no spacers in the viewport on a warm passive Back remount at the top', () => {
  const shown = [
    { key: 'working', rootIds: ids.slice(0, 1) },
    { key: 'later', rootIds: ids.slice(1, 2) },
    { key: 'done', rootIds: ids.slice(2, 32) },
  ];
  // At zero there is nothing to restore, so isolate Compact from anchor restoration.
  const active = mount({ shown });
  tick(12);
  expect(active.view.dataset.sized).toBe('true');
  expect(active.view.scrollTop).toBe(0);
  expect(anchor(active.view, '$row2')!.getBoundingClientRect().top).toBeLessThan(
    active.view.getBoundingClientRect().bottom
  );
  active.unmount();

  const rects = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  rects.mockClear();
  const { container } = render(
    <PassivePeekContext.Provider value>
      <List memory={active.memory} shown={shown} />
    </PassivePeekContext.Provider>
  );
  const view = container.querySelector<HTMLElement>('[data-view]')!;
  tick(3);
  expect(rects).not.toHaveBeenCalled();

  expect(view.scrollTop).toBe(0);
  expect(visibleSpacerKeys(view)).toEqual([]);
});

it('freezes a warm passive Back peek but discovers enough to show an explicit cold target', () => {
  const warm = mount();
  tick(12);
  layout.scroll(warm.view, 420);
  warm.unmount();

  const observers = layout.observers;
  const rects = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  const peekTree = (passive: boolean) => (
    <PassivePeekContext.Provider value={passive}>
      <List memory={warm.memory} />
    </PassivePeekContext.Provider>
  );
  rects.mockClear();
  const peek = render(peekTree(true));
  tick(3);
  expect(layout.observers).toBe(observers);
  expect(rects).not.toHaveBeenCalled();

  const computed = vi.spyOn(window, 'getComputedStyle');
  peek.rerender(peekTree(false));
  expect(layout.observers).toBe(observers + 1);
  const resumedView = peek.container.querySelector<HTMLElement>('[data-view]')!;
  expect(computed).toHaveBeenCalledWith(resumedView.firstElementChild);
  rects.mockClear();
  tick(12);
  expect(rects).not.toHaveBeenCalled();
  expect(anchor(resumedView, '$row60')).toBeNull();
  peek.unmount();

  const coldMemory: ScrollAnchorMemory = new Map([
    ['!room', { scrollTop: 1, anchors: [{ key: '$row30', offset: 160 }] }],
  ]);
  const cold = render(
    <PassivePeekContext.Provider value>
      <List memory={coldMemory} peekTarget="$row30" restoreAnchors />
    </PassivePeekContext.Provider>
  );
  const coldView = cold.container.querySelector<HTMLElement>('[data-view]')!;
  tick(6);
  expect(layout.observers).toBe(observers + 3);
  expect(coldView.scrollTop).toBeGreaterThan(0);
  expect(coldView.dataset.ready).toBe('true');
  expect(anchor(coldView, '$row30')).not.toBeNull();
  expect(anchor(coldView, '$row31')).not.toBeNull();
  expect(coldView.dataset.sized).toBe('false');
  rects.mockClear();
  tick(6);
  expect(rects).not.toHaveBeenCalled();
});

it('shows no spacers when a cold Back peek from a directly opened thread clamps', () => {
  // The stub's scroll extent excludes gaps, so use none in either the fixture or its rects.
  vi.restoreAllMocks();
  setupLayout({ gap: 0, clampScrollTop: true });
  const memory: ScrollAnchorMemory = new Map();
  const target = '$row95';
  takeCompactFocusRequest(memory, '!room', { eventId: target, entryKey: undefined, preview: true });
  const { container } = render(
    <PassivePeekContext.Provider value>
      <List memory={memory} shown={shortTailGroups} peekTarget={target} restoreAnchors rowGap={0} />
    </PassivePeekContext.Provider>
  );
  const view = container.querySelector<HTMLElement>('[data-view]')!;
  // Check the first anchor write while the peek is still passive.
  for (let frame = 0; frame < 12 && view.scrollTop === 0; frame += 1) tick(1);
  expect(view.scrollTop).toBeGreaterThan(0);
  expect(view.scrollTop).toBe(view.scrollHeight - view.clientHeight);

  expect(visibleSpacerKeys(view)).toEqual([]);
});
