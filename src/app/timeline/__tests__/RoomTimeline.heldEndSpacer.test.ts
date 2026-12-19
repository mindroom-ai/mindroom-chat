import React from 'react';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import * as deepTrace from '../../diagnostics/deepTrace';
import * as nativeBridge from '../../diagnostics/nativeDiagnosticsBridge';

const heldReportState = vi.hoisted(() => ({
  active: false,
  onLayoutCommit: undefined as (() => void) | undefined,
}));

vi.mock('../timelineScrollLedgerController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../timelineScrollLedgerController')>();
  const { useInsertionEffect, useLayoutEffect } = await import('react');
  return {
    ...actual,
    useTimelineScrollLedgerController: (
      opts: Parameters<typeof actual.useTimelineScrollLedgerController>[0]
    ) => {
      const ledger = actual.useTimelineScrollLedgerController(opts);
      const held = heldReportState.active;
      useInsertionEffect(() => {
        heldReportState.active = false;
      });
      useLayoutEffect(() => {
        heldReportState.onLayoutCommit?.();
      });
      return {
        ...ledger,
        unrenderedRowMove: () => held || ledger.unrenderedRowMove(),
        unrenderedInRowReport: () => held || ledger.unrenderedInRowReport(),
      };
    },
  };
});

import {
  create,
  createControlledRoomTimelineHarness,
  DEFAULT_THREAD_FILTER_STATE,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  roomThreadListThreadsMock,
  roomTimelineVirtualizerState,
  scrollType,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';

const originalResizeObserver = globalThis.ResizeObserver;
class ResizeObserverStub {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
});

afterAll(() => {
  vi.stubGlobal('ResizeObserver', originalResizeObserver);
});

afterEach(() => {
  heldReportState.active = false;
  heldReportState.onLayoutCommit = undefined;
  const virtualizer = roomTimelineVirtualizerState.lastInstance as
    { measurementsCache?: unknown[]; _holdOffset?: number } | undefined;
  if (virtualizer) {
    virtualizer.measurementsCache = [];
    delete virtualizer._holdOffset;
  }
});

type CommitSnapshot = {
  innerHeight: unknown;
  spacerNode: ReactTestInstance | undefined;
  spacerHeight: unknown;
  spacerFlexShrink: unknown;
  spacerAriaHidden: unknown;
  spacerMarker: unknown;
  spacerCountInsideContent: number;
  scrollChildRoles: string[];
  threadHeaderParent?: 'scroll' | 'content' | 'other';
  rowsParentIsContent: boolean;
};

const hostParent = (node: ReactTestInstance) => {
  let parent = node.parent;
  while (parent && typeof parent.type !== 'string') parent = parent.parent;
  return parent;
};

const readCommitSnapshot = (renderer: ReturnType<typeof create>): CommitSnapshot => {
  const scroll = renderer.root.findByType(scrollType);
  const inner = renderer.root.find(
    (node) => node.type === 'div' && node.props['data-timeline-rows'] !== undefined
  );
  const content = renderer.root.find(
    (node) => node.type === 'div' && node.props.direction === 'Column' && node.props.justifyContent
  );
  const [header] = scroll.findAllByProps({ 'data-thread-header': '' });
  const headerParent = header && hostParent(header);
  const directChildren = scroll.children.filter(
    (child): child is ReactTestInstance => typeof child !== 'string'
  );
  // The sticky top inset uses a CSS length, while the end spacer has a numeric height even at 0.
  const spacer = directChildren.find(
    (child) => child.type === 'div' && typeof child.props.style?.height === 'number'
  );
  const scrollChildRoles = directChildren
    .map((child) => {
      if (child === content) return 'content';
      if (child === spacer) return 'spacer';
      if (child.type === 'span' && child.props.style?.height === 0) return 'endAnchor';
      return '';
    })
    .filter(Boolean);

  return {
    innerHeight: inner.props.style?.height,
    spacerNode: spacer,
    spacerHeight: spacer?.props.style?.height,
    spacerFlexShrink: spacer?.props.style?.flexShrink,
    spacerAriaHidden: spacer?.props['aria-hidden'],
    spacerMarker: spacer?.props['data-held-end-spacer'],
    spacerCountInsideContent: content.findAll(
      (node) => node.props['data-held-end-spacer'] !== undefined
    ).length,
    scrollChildRoles,
    threadHeaderParent:
      header &&
      (headerParent === scroll ? 'scroll' : headerParent === content ? 'content' : 'other'),
    rowsParentIsContent: hostParent(inner) === content,
  };
};

const expectedSpacer = (height: number) => ({
  spacerHeight: height,
  spacerFlexShrink: 0,
  spacerAriaHidden: true,
  spacerMarker: height > 0 ? '' : undefined,
  scrollChildRoles: ['content', 'spacer', 'endAnchor'],
});

const setVirtualizerEnd = (lastEnd: number, holdOffset = 0) => {
  const virtualizer = roomTimelineVirtualizerState.lastInstance as {
    measurementsCache: Array<{
      index: number;
      start: number;
      size: number;
      end: number;
      key: number;
      lane: number;
    }>;
    _holdOffset?: number;
  };
  const count = roomTimelineVirtualizerState.lastOptions!.count;
  expect(count).toBeGreaterThan(0);
  virtualizer.measurementsCache = Array.from({ length: count }, (_value, index) => ({
    index,
    start: index === count - 1 ? 0 : index * 100,
    size: index === count - 1 ? lastEnd : 100,
    end: index === count - 1 ? lastEnd : (index + 1) * 100,
    key: index,
    lane: 0,
  }));
  virtualizer._holdOffset = holdOffset;
  roomTimelineVirtualizerState.totalSize = lastEnd;
};

const makeNodeMock = (
  contentRect: { top: number; bottom: number },
  innerRect: { top: number; bottom: number },
  heldHeightPx = 500,
  warmLastRow?: number
) => {
  const scrollElement = {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getBoundingClientRect: vi.fn(() => ({ top: 0, bottom: 600, width: 390, height: 600 })),
    querySelector: vi.fn((selector: string) =>
      warmLastRow !== undefined && selector === `[data-index="${warmLastRow}"]`
        ? { getBoundingClientRect: () => ({ top: 100, bottom: 140 }) }
        : null
    ),
    querySelectorAll: vi.fn(() => []),
    scrollHeight: warmLastRow === undefined ? 1200 : 600,
    clientHeight: 600,
    offsetHeight: 600,
    scrollTop: warmLastRow === undefined ? 600 : 0,
    scrollTo: vi.fn(),
  };
  const contentElement = { getBoundingClientRect: () => contentRect };
  const innerElement = {
    style: { height: `${heldHeightPx}px` },
    getBoundingClientRect: () => innerRect,
    querySelectorAll: () => [],
  };
  return (element: React.ReactElement) => {
    if (element.type === scrollType) return scrollElement;
    const props = element.props as Record<string, unknown> | undefined;
    if (props?.['data-timeline-rows'] !== undefined) return innerElement;
    if (element.type === 'div' && props?.direction === 'Column' && props.justifyContent)
      return contentElement;
    return null;
  };
};

const setupThread = (rootId: string, replyCount = 4) => {
  const root = makeEvent(rootId, { isThreadRoot: true, ts: 1 });
  const events = [
    root,
    ...Array.from({ length: replyCount }, (_value, index) =>
      makeEvent(`${rootId}-reply-${index}`, { threadRootId: rootId, ts: index + 2 })
    ),
  ];
  const room = makeRoom({ liveEvents: [root] });
  threadRenderStateMock.threadEvents = events;
  threadRenderStateMock.threadEventIndexMapRef.current = new Map(
    events.map((event, index) => [event.getId(), index])
  );
  return { room, rootId };
};

const runHeldUpdate = async (
  renderer: ReturnType<typeof create>,
  element: React.ReactElement,
  lastEnd: number,
  options?: { holdOffset?: number; onCommit?: (commitIndex: number) => void }
): Promise<CommitSnapshot[]> => {
  const commits: CommitSnapshot[] = [];
  setVirtualizerEnd(lastEnd, options?.holdOffset ?? 0);
  heldReportState.active = true;
  heldReportState.onLayoutCommit = () => {
    const index = commits.length;
    commits.push(readCommitSnapshot(renderer));
    options?.onCommit?.(index);
  };
  try {
    await act(async () => {
      renderer.update(React.cloneElement(element));
      await flushAsyncWork(2);
    });
  } finally {
    heldReportState.onLayoutCommit = undefined;
  }
  return commits;
};

const mountTimeline = async (
  element: React.ReactElement,
  createNodeMock: (element: React.ReactElement) => unknown
) => {
  let renderer!: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(element, { createNodeMock });
    await flushAsyncWork(2);
  });
  return renderer;
};

const stubPaddingStyle = (paddingTop: string, paddingBottom: string) =>
  vi.spyOn(globalThis, 'getComputedStyle').mockReturnValue({
    paddingTop,
    paddingBottom,
    scrollPaddingTop: '0px',
  } as unknown as CSSStyleDeclaration);

importBeforeTests(() => import('../RoomTimeline'));

describe('RoomTimeline held-list end spacer', () => {
  it('records one viewport reveal with the opening ordinal when warm rows already fit', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const { room, rootId } = setupThread('$warm-root', 2);
    const status = vi.spyOn(deepTrace, 'getDeepTraceRuntimeStatus').mockReturnValue('recording');
    const enabled = vi.spyOn(deepTrace, 'isDeepTraceRecording').mockReturnValue(true);
    const native = vi
      .spyOn(nativeBridge, 'recordNativeThreadMilestone')
      .mockImplementation(() => {});
    const element = React.createElement(Harness, { room, threadId: rootId });
    let renderer: ReturnType<typeof create> | undefined;
    try {
      renderer = await mountTimeline(
        element,
        makeNodeMock({ top: 0, bottom: 600 }, { top: 0, bottom: 140 }, 140, 2)
      );
      const starts = native.mock.calls.filter(([, phase]) => phase === 'thread.open.start');
      const reveals = native.mock.calls.filter(([, phase]) => phase === 'thread.viewport.reveal');
      expect(starts).toHaveLength(1);
      const [ordinal] = starts[0]!;
      expect(reveals).toEqual([
        [
          ordinal,
          'thread.viewport.reveal',
          expect.objectContaining({
            trace_id: ordinal,
            row_count: 3,
            ready_at_end: true,
            timed_out: false,
          }),
          undefined,
        ],
      ]);
    } finally {
      act(() => renderer?.unmount());
      native.mockRestore();
      enabled.mockRestore();
      status.mockRestore();
    }
  });

  it('keeps the sticky header and growth spacer outside the observed rows content during held commits', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const { room, rootId } = setupThread('$harbor-growth');
    const styleSpy = stubPaddingStyle('0px', '40px');
    const element = React.createElement(Harness, {
      room,
      threadId: rootId,
      extraProps: { threadHeader: React.createElement('section', null, 'Harbor log') },
    });
    let renderer: ReturnType<typeof create> | undefined;

    try {
      renderer = await mountTimeline(
        element,
        makeNodeMock({ top: 0, bottom: 540 }, { top: 0, bottom: 500 })
      );
      const initial = readCommitSnapshot(renderer);
      expect(initial).toMatchObject(expectedSpacer(0));
      const commits = await runHeldUpdate(renderer, element, 580, {
        onCommit: (commitIndex) => {
          if (commitIndex !== 0) return;
          // Second consecutive ResizeObserver pass before the first deferred commit settles.
          setVirtualizerEnd(620);
          heldReportState.active = true;
        },
      });

      expect(commits.length).toBeGreaterThanOrEqual(3);
      expect(commits[0]).toMatchObject({
        innerHeight: 500,
        ...expectedSpacer(80),
        spacerCountInsideContent: 0,
        threadHeaderParent: 'scroll',
        rowsParentIsContent: true,
      });
      expect(commits[1]).toMatchObject({
        innerHeight: 500,
        ...expectedSpacer(120),
      });
      expect(commits.at(-1)).toMatchObject({
        innerHeight: 620,
        ...expectedSpacer(0),
      });
      // ReactTestInstance keeps its identity across updates, but not across a remount.
      expect(commits.every(({ spacerNode }) => spacerNode === initial.spacerNode)).toBe(true);
    } finally {
      styleSpy.mockRestore();
      act(() => renderer?.unmount());
    }
  });

  it('subtracts minHeight slack in short threads and bottom-aligned rooms', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const { room, rootId } = setupThread('$harbor-slack', 2);
    const styleSpy = stubPaddingStyle('60px', '60px');
    let renderer: ReturnType<typeof create> | undefined;

    try {
      // Start-aligned thread: content 800, inner bottom 540, paddingBottom 60 => 200 px slack.
      const threadEl = React.createElement(Harness, { room, threadId: rootId });
      renderer = await mountTimeline(
        threadEl,
        makeNodeMock({ top: 0, bottom: 800 }, { top: 40, bottom: 540 })
      );
      expect((await runHeldUpdate(renderer, threadEl, 650))[0]).toMatchObject({
        innerHeight: 500,
        ...expectedSpacer(0),
      });
      expect((await runHeldUpdate(renderer, threadEl, 760))[0]).toMatchObject({
        innerHeight: 500,
        ...expectedSpacer(60),
      });
      act(() => renderer?.unmount());

      // Bottom-aligned room: inner top 220, content top 0, paddingTop 60 => 160 px slack.
      const roomOnly = makeRoom({ liveEvents: [makeEvent('$harbor-room-1', { ts: 1 })] });
      const roomEl = React.createElement(Harness, { room: roomOnly });
      renderer = await mountTimeline(
        roomEl,
        makeNodeMock({ top: 0, bottom: 800 }, { top: 220, bottom: 720 })
      );
      expect((await runHeldUpdate(renderer, roomEl, 700))[0]).toMatchObject({
        innerHeight: 500,
        ...expectedSpacer(40),
      });
    } finally {
      styleSpy.mockRestore();
      act(() => renderer?.unmount());
    }
  });

  it('keeps a zero-height spacer on shrink or holdOffset !== 0, but none with latestAtTop', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const { room, rootId } = setupThread('$harbor-guards');
    const createNodeMock = makeNodeMock({ top: 0, bottom: 540 }, { top: 0, bottom: 500 });
    const styleSpy = stubPaddingStyle('0px', '40px');
    const threadEl = React.createElement(Harness, { room, threadId: rootId });
    let renderer: ReturnType<typeof create> | undefined;

    try {
      renderer = await mountTimeline(threadEl, createNodeMock);
      expect((await runHeldUpdate(renderer, threadEl, 420))[0]).toMatchObject({
        innerHeight: 500,
        ...expectedSpacer(0),
      });
      expect((await runHeldUpdate(renderer, threadEl, 500))[0]).toMatchObject({
        innerHeight: 500,
        ...expectedSpacer(0),
      });
      const heldOffsetCommits = await runHeldUpdate(renderer, threadEl, 580, { holdOffset: 120 });
      expect(heldOffsetCommits[0]).toMatchObject({
        innerHeight: 500,
        ...expectedSpacer(0),
      });
      act(() => renderer?.unmount());

      const rootA = makeEvent('$harbor-top-a', { isThreadRoot: true, ts: 100 });
      const rootB = makeEvent('$harbor-top-b', { isThreadRoot: true, ts: 200 });
      const latestAtTopRoom = makeRoom({ liveEvents: [rootA, rootB] });
      roomThreadListThreadsMock.push(
        { id: rootA.getId(), rootEvent: rootA },
        { id: rootB.getId(), rootEvent: rootB }
      );
      const latestAtTopEl = React.createElement(Harness, {
        room: latestAtTopRoom,
        initialViewMode: 'threaded',
        initialThreadFilterState: { ...DEFAULT_THREAD_FILTER_STATE, tags: new Map() },
      });
      renderer = await mountTimeline(latestAtTopEl, createNodeMock);
      expect((await runHeldUpdate(renderer, latestAtTopEl, 580))[0]).toMatchObject({
        innerHeight: 500,
        spacerNode: undefined,
        scrollChildRoles: ['endAnchor', 'content'],
      });
    } finally {
      styleSpy.mockRestore();
      act(() => renderer?.unmount());
    }
  });
});
