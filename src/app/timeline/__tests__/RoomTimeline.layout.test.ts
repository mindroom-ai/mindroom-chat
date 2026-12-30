import React from 'react';
import { Direction } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { CachedThreadEventPage } from '../../event-store/cache/db';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  makeEvent,
  makeRoom,
  makeThread,
  makeTimeline,
  pluginRowHiddenMock,
  roomIntroType,
  roomTimelineVirtualizerState,
  saveThreadOpenSeedSnapshot,
  scrollType,
  threadRenderStateMock,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import { THREAD_REVEAL_AFTER_MS } from '../useThreadOpeningReveal';

const pinRows = vi.hoisted(() => ({ leading: false }));

vi.mock('../usePinHistoryRows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../usePinHistoryRows')>();
  return {
    ...actual,
    usePinHistoryRows: (options: Parameters<typeof actual.usePinHistoryRows>[0]) => {
      const rows = actual.usePinHistoryRows(options);
      return {
        ...rows,
        renderAfterRoomRow: (id?: string) =>
          id === undefined && pinRows.leading
            ? [React.createElement('button', { key: 'pin', 'data-testid': 'leading-pin' })]
            : rows.renderAfterRoomRow(id),
      };
    },
  };
});

const findTimelineContentBox = (renderer: ReturnType<typeof create>) => {
  const matches = renderer.root.findAll(
    (node) => node.type === 'div' && node.props.style?.minHeight === '100%'
  );
  expect(matches).toHaveLength(1);
  return matches[0];
};

importBeforeTests(() => import('../RoomTimeline'));

describe('RoomTimeline layout', () => {
  it('top-aligns short active thread timelines', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    const threadRoot = makeEvent('$thread-root');
    threadRenderStateMock.threadEvents = [threadRoot];
    const room = makeRoom({ liveEvents: [threadRoot] });

    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(
        React.createElement(ControlledRoomTimeline, {
          room,
          threadId: '$thread-root',
        })
      );
      await flushAsyncWork(1);
    });

    expect(findTimelineContentBox(renderer!)!.props.justifyContent).toBe('Start');
  });

  it.each(['matching summary', 'missing replies'] as const)(
    'aligns a short thread with a backward cursor and %s',
    async (coverage) => {
      const { RoomTimeline } = await import('../RoomTimeline');
      const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
      const root = makeEvent('$root', { isThreadRoot: true });
      const latest = makeEvent('$latest', {
        ts: 2,
        threadRootId: '$root',
        relation: { rel_type: 'm.thread', event_id: '$root' },
      });
      const matching = coverage === 'matching summary';
      const thread = Object.assign(makeThread('$root', root, [root, latest]), {
        initialEventsFetched: true,
        serverThreadSummary: { count: matching ? 1 : 2, latest_event: latest.event },
      });
      const live = thread.getUnfilteredTimelineSet().getLiveTimeline();
      live.setPaginationToken('older', Direction.Backward);
      const room = makeRoom({ liveEvents: [root], threads: [thread] });
      threadRenderStateMock.threadEvents = [root, latest];
      let renderer: ReturnType<typeof create> | undefined;
      try {
        await act(async () => {
          renderer = create(React.createElement(Harness, { room, threadId: '$root' }));
          await flushAsyncWork(1);
        });
        expect(findTimelineContentBox(renderer!)!.props.justifyContent).toBe(
          matching ? 'Start' : 'End'
        );
      } finally {
        act(() => renderer?.unmount());
      }
    }
  );

  it.each([
    { countSource: 'server summary', initialCursor: 'initial' },
    { countSource: 'server summary', initialCursor: null },
    { countSource: 'root bundle', initialCursor: 'initial' },
    { countSource: 'root bundle', initialCursor: null },
    { countSource: 'retained root bundle', initialCursor: null },
  ])(
    'chooses End for a delayed partial page after revealing a root with a $countSource and initial cursor $initialCursor',
    async ({ countSource, initialCursor }) => {
      const { RoomTimeline } = await import('../RoomTimeline');
      const { readCachedThreadSnapshot } = await import('../../event-store/cache/db');
      const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
      const retained = countSource === 'retained root bundle';
      const latest = makeEvent('$latest', {
        ts: 1,
        threadRootId: '$root',
        relation: { rel_type: 'm.thread', event_id: '$root' },
      });
      const summary = { count: 5, latest_event: latest.event };
      const root = makeEvent('$root', {
        isThreadRoot: true,
        ...(countSource !== 'server summary' && {
          unsigned: { 'm.relations': { 'm.thread': summary } },
        }),
      });
      const thread = Object.assign(makeThread('$root', retained ? undefined : root), {
        initialize: vi.fn(() => new Promise<void>(() => {})),
        ...(countSource === 'server summary' && { serverThreadSummary: summary }),
      });
      const room = makeRoom({ liveEvents: retained ? [] : [root], threads: [thread] });
      Object.assign(thread, { room });
      if (retained) {
        saveThreadOpenSeedSnapshot(room as never, '$root', [root] as never);
        vi.mocked(readCachedThreadSnapshot).mockReturnValue(new Promise(() => {}));
      }
      const live = thread.getUnfilteredTimelineSet().getLiveTimeline();
      live.setPaginationToken(initialCursor, Direction.Backward);
      threadRenderStateMock.threadEvents = [root];
      threadRenderStateMock.loadedReplyCount = 0;
      const timeline = React.createElement(Harness, { room, threadId: '$root' });
      let renderer: ReturnType<typeof create> | undefined;
      vi.useFakeTimers();
      try {
        await act(async () => {
          renderer = create(timeline);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
        });
        if (retained) expect(readCachedThreadSnapshot).toHaveBeenCalled();
        const rows = renderer!.root.findByProps({ 'data-timeline-rows': '' });
        expect(rows.props.style.visibility).toBeUndefined();
        expect(findTimelineContentBox(renderer!)!.props.justifyContent).toBe('Start');

        await act(async () => {
          thread.addEvents([latest], false);
          live.setPaginationToken('older', Direction.Backward);
          thread.initialEventsFetched = true;
          threadRenderStateMock.threadEvents = [root, latest];
          threadRenderStateMock.loadedReplyCount = 1;
          renderer!.update(React.cloneElement(timeline));
        });
        expect(findTimelineContentBox(renderer!)!.props.justifyContent).toBe('End');
      } finally {
        act(() => renderer?.unmount());
        vi.useRealTimers();
      }
    }
  );

  it.each([
    { opening: 'the root', alignment: 'Start' },
    { opening: 'a hidden reply', alignment: 'End' },
    { opening: 'a hidden reply and its reaction', alignment: 'End' },
    { opening: 'no rows', alignment: 'End' },
  ] as const)('uses $alignment after a live reply when opening with $opening', async (testCase) => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const root = makeEvent('$root', { isThreadRoot: true });
    const reply = (id: string, ts: number) =>
      makeEvent(id, {
        ts,
        threadRootId: '$root',
        relation: { rel_type: 'm.thread', event_id: '$root' },
      });
    const hidden = reply('$hidden', 1);
    const reaction = makeEvent('$reaction', {
      ts: 2,
      type: 'm.reaction',
      threadRootId: '$root',
      relation: { rel_type: 'm.annotation', event_id: '$hidden' },
    });
    const latest = reply('$latest', 3);
    const hasRoot = testCase.opening === 'the root';
    const openingRows = {
      'the root': [root],
      'a hidden reply': [hidden],
      'a hidden reply and its reaction': [hidden, reaction],
      'no rows': [],
    }[testCase.opening];
    const replies = openingRows.filter((event) => event.isRelation('m.thread'));
    const thread = Object.assign(makeThread('$root', hasRoot ? root : undefined, replies), {
      initialize: vi.fn(() => new Promise<void>(() => {})),
    });
    const live = thread.getUnfilteredTimelineSet().getLiveTimeline();
    live.setPaginationToken('older', Direction.Backward);
    const room = makeRoom({ liveEvents: hasRoot ? [root] : [], threads: [thread] });
    pluginRowHiddenMock.test = (event) => event.eventId === '$hidden';
    threadRenderStateMock.threadEvents = openingRows;
    threadRenderStateMock.loadedReplyCount = replies.length;
    const timeline = React.createElement(Harness, { room, threadId: '$root' });
    let renderer: ReturnType<typeof create> | undefined;
    vi.useFakeTimers();
    try {
      await act(async () => {
        renderer = create(timeline);
      });
      const visibility = () =>
        renderer!.root.findByProps({ 'data-timeline-rows': '' }).props.style.visibility;
      const alignment = () => findTimelineContentBox(renderer!)!.props.justifyContent;
      expect(visibility()).toBe('hidden');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
      });
      expect(visibility()).toBeUndefined();
      expect(alignment()).toBe('Start');

      await act(async () => {
        thread.addEvents([latest], false);
        threadRenderStateMock.threadEvents = [...openingRows, latest];
        threadRenderStateMock.loadedReplyCount = replies.length + 1;
        renderer!.update(React.cloneElement(timeline));
      });
      expect(live.getPaginationToken(Direction.Backward)).toBe('older');
      expect(alignment()).toBe(testCase.alignment);
    } finally {
      act(() => renderer?.unmount());
      vi.useRealTimers();
    }
  });

  it('does not choose End from a hidden-only tail before the complete thread is revealed', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const root = makeEvent('$root', { isThreadRoot: true });
    const reply = (id: string, ts: number) =>
      makeEvent(id, {
        ts,
        threadRootId: '$root',
        relation: { rel_type: 'm.thread', event_id: '$root' },
      });
    const hidden = reply('$hidden', 2);
    const latest = reply('$latest', 3);
    pluginRowHiddenMock.test = (event) => event.eventId === '$hidden';
    threadRenderStateMock.threadEvents = [hidden];
    const room = makeRoom({ liveEvents: [root, hidden, latest] });
    const timeline = React.createElement(Harness, { room, threadId: '$root' });
    let renderer: ReturnType<typeof create> | undefined;
    vi.useFakeTimers();
    try {
      await act(async () => {
        renderer = create(timeline);
        await flushAsyncWork(1);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
      });
      const rows = renderer!.root.findByProps({ 'data-timeline-rows': '' });
      expect(rows.props.style.visibility).toBeUndefined();

      threadRenderStateMock.threadEvents = [root, hidden, latest];
      await act(async () => {
        renderer!.update(React.cloneElement(timeline));
        await flushAsyncWork(1);
      });
      expect(findTimelineContentBox(renderer!)!.props.justifyContent).toBe('Start');
    } finally {
      act(() => renderer?.unmount());
      vi.useRealTimers();
    }
  });

  it.each([
    { boundary: 'terminal', cache: 'settled', alignment: 'Start' },
    { boundary: 'terminal', cache: 'pending', alignment: 'End' },
    { boundary: 'unknown', cache: 'settled', alignment: 'End' },
  ])('aligns a rootless tail with $boundary boundary and $cache cache', async (testCase) => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { readCachedThreadSnapshot } = await import('../../event-store/cache/db');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const latest = makeEvent('$latest', {
      ts: 2,
      threadRootId: '$root',
      relation: { rel_type: 'm.thread', event_id: '$root' },
    });
    const thread = makeThread('$root', undefined, [latest]);
    thread.initialEventsFetched = testCase.boundary === 'terminal';
    const room = makeRoom({ threads: [thread] });
    threadRenderStateMock.threadEvents = [latest];
    let releaseCache: ((page: CachedThreadEventPage) => void) | undefined;
    if (testCase.cache === 'pending') {
      vi.mocked(readCachedThreadSnapshot).mockReturnValue(
        new Promise((resolve) => {
          releaseCache = resolve;
        })
      );
    }
    let renderer: ReturnType<typeof create> | undefined;
    vi.useFakeTimers();
    try {
      await act(async () => {
        renderer = create(React.createElement(Harness, { room, threadId: '$root' }));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
      });
      expect(readCachedThreadSnapshot).toHaveBeenCalled();
      const rows = renderer!.root.findByProps({ 'data-timeline-rows': '' });
      expect(rows.props.style.visibility).toBeUndefined();
      const alignment = () => findTimelineContentBox(renderer!)!.props.justifyContent;
      expect(alignment()).toBe(testCase.alignment);
      if (releaseCache) {
        await act(async () => {
          releaseCache?.({ events: [], hasMoreBefore: false });
          await flushAsyncWork();
        });
        expect(alignment()).toBe('End');
      }
    } finally {
      act(() => renderer?.unmount());
      vi.useRealTimers();
    }
  });

  it.each([
    { summary: 'stale', alignment: 'End' },
    { summary: 'matching', alignment: 'Start' },
  ])('aligns a retained seed and live tail with a $summary summary', async (testCase) => {
    const { summary, alignment } = testCase;
    const { RoomTimeline } = await import('../RoomTimeline');
    const { ThreadLoadOlderLine } = await import('../RoomTimelineOverlays');
    const { readCachedThreadSnapshot } = await import('../../event-store/cache/db');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const root = makeEvent('$root', {
      isThreadRoot: true,
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const reply = (id: string, ts: number) =>
      makeEvent(id, {
        ts,
        threadRootId: '$root',
        relation: { rel_type: 'm.thread', event_id: '$root' },
      });
    const seed = reply('$seed', 1);
    const gap = reply('$gap', 2);
    const latest = reply('$latest', 3);
    const thread = Object.assign(makeThread('$root', root, [latest]), {
      serverThreadSummary: {
        count: 2,
        latest_event: (summary === 'matching' ? latest : seed).event,
      },
      initialize: vi.fn(() => new Promise<void>(() => {})),
    });
    const room = makeRoom({ liveEvents: [root], threads: [thread] });
    Object.assign(thread, { room });
    saveThreadOpenSeedSnapshot(room as never, '$root', [seed] as never);
    threadRenderStateMock.threadEvents = [root, seed, latest];
    threadRenderStateMock.loadedReplyCount = 2;
    let releaseCache!: (page: CachedThreadEventPage) => void;
    vi.mocked(readCachedThreadSnapshot).mockReturnValue(
      new Promise((resolve) => {
        releaseCache = resolve;
      })
    );
    const timeline = React.createElement(Harness, { room, threadId: '$root' });
    let renderer: ReturnType<typeof create> | undefined;
    vi.useFakeTimers();
    try {
      await act(async () => {
        renderer = create(timeline);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(THREAD_REVEAL_AFTER_MS);
      });
      expect(thread.initialize).toHaveBeenCalled();
      expect(readCachedThreadSnapshot).toHaveBeenCalled();
      expect(renderer!.root.findAllByType(ThreadLoadOlderLine)).toHaveLength(0);
      const rows = renderer!.root.findByProps({ 'data-timeline-rows': '' });
      expect(rows.props.style.visibility).toBeUndefined();
      const first = findTimelineContentBox(renderer!)!.props.justifyContent;
      await act(async () => {
        if (summary === 'stale') {
          threadRenderStateMock.threadEvents = [root, seed, gap, latest];
          threadRenderStateMock.loadedReplyCount = 3;
        }
        releaseCache({ events: [], hasMoreBefore: false });
        renderer!.update(React.cloneElement(timeline));
      });
      expect(first).toBe(alignment);
      expect(findTimelineContentBox(renderer!)!.props.justifyContent).toBe(alignment);
    } finally {
      act(() => renderer?.unmount());
      vi.useRealTimers();
    }
  });

  it.each([
    { threadId: '$root', seeded: true },
    { threadId: '$root', eventId: '$root', seeded: false },
    { threadId: '$root', forkAt: '$point', seeded: false },
    { threadId: '~local', seeded: false },
  ])(
    'only tail-seeds an untargeted, confirmed thread parameter set %o',
    async ({ seeded, ...route }) => {
      const { RoomTimeline } = await import('../RoomTimeline');
      const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
      const root = makeEvent(route.threadId, { isThreadRoot: true });
      const point = makeEvent('$point', { threadRootId: route.threadId });
      const room = makeRoom({ liveEvents: [root, point] });
      threadRenderStateMock.threadEvents = [root, point];
      await act(async () => {
        create(React.createElement(Harness, { room, ...route }));
        await flushAsyncWork(1);
      });
      expect(typeof roomTimelineVirtualizerState.lastOptions?.initialOffset === 'function').toBe(
        seeded
      );
    }
  );

  it('keeps normal room timelines bottom-aligned', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    const room = makeRoom({ liveEvents: [makeEvent('$message')] });

    let renderer: ReturnType<typeof create> | undefined;

    await act(async () => {
      renderer = create(
        React.createElement(ControlledRoomTimeline, {
          room,
        })
      );
      await flushAsyncWork(1);
    });

    expect(findTimelineContentBox(renderer!)!.props.justifyContent).toBe('End');
  });

  it('shows the minimap only inside a thread', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const root = makeEvent('$root', { isThreadRoot: true });
    const reply = makeEvent('$reply', { threadRootId: '$root' });
    const room = makeRoom({ liveEvents: [root, makeEvent('$message')] });
    threadRenderStateMock.threadEvents = [root, reply];
    const mediaQuery = window.matchMedia('(pointer: fine)');
    const matchMedia = vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      ...mediaQuery,
      matches: query === '(pointer: fine)',
    }));
    let renderer: ReturnType<typeof create> | undefined;
    const hasMinimap = () =>
      renderer!.root.findAllByProps({ 'data-testid': 'timeline-minimap' }).length > 0;
    try {
      await act(async () => {
        renderer = create(React.createElement(Harness, { room }));
        await flushAsyncWork(1);
      });
      expect(hasMinimap()).toBe(false);

      await act(async () => {
        renderer!.update(React.createElement(Harness, { room, threadId: '$root' }));
        await flushAsyncWork(1);
      });
      expect(hasMinimap()).toBe(true);
    } finally {
      act(() => renderer?.unmount());
      matchMedia.mockRestore();
    }
  });

  it('renders threadHeader directly inside ThreadTimelineHeader while keeping Scroll size="300"', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { ThreadTimelineHeader } = await import('../../threads/ThreadTimelineHeader');
    const ControlledRoomTimeline = createControlledRoomTimelineHarness(RoomTimeline as never);
    const threadRoot = makeEvent('$thread-root');
    threadRenderStateMock.threadEvents = [threadRoot];
    const room = makeRoom({ liveEvents: [threadRoot] });
    const threadHeader = React.createElement('section', {
      'data-testid': 'example-thread-banner',
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(ControlledRoomTimeline, {
            room,
            threadId: '$thread-root',
            extraProps: { threadHeader },
          })
        );
        await flushAsyncWork(1);
      });

      const header = renderer!.root.findByType(ThreadTimelineHeader);
      expect(header.props.children).toBe(threadHeader);

      const bannerNode = header.findByProps({ 'data-testid': 'example-thread-banner' });
      const headerContent = bannerNode.parent;
      expect(headerContent?.type).toBe('div');
      expect(headerContent?.props.style?.display).toBe('flow-root');
      expect(headerContent?.props.style?.paddingInlineEnd).toBeUndefined();
      expect(headerContent?.props.style?.paddingRight).toBeUndefined();

      // Keeps folds' 8px inline-end gutter on the scroller so message hover toolbars stay clear of InsetScrollbar.
      const scroll = renderer!.root.findByType(scrollType);
      expect(scroll.props.size).toBe('300');
    } finally {
      act(() => renderer?.unmount());
    }
  });

  it('reserves a leading virtual tile only for the room intro or leading pins', async () => {
    const { RoomTimeline } = await import('../RoomTimeline');
    const { ROOM_INTRO_KEY } = await import('../roomTimelineRows');
    const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
    const roomAtStart = makeRoom({ liveEvents: [makeEvent('$first')] });
    const roomMidHistory = makeRoom({
      liveTimeline: makeTimeline([makeEvent('$later')], { backwardToken: 'tok-back' }),
    });
    let renderer: ReturnType<typeof create> | undefined;
    const keys = () => {
      const options = roomTimelineVirtualizerState.lastOptions!;
      return Array.from({ length: options.count }, (_, index) => options.getItemKey?.(index));
    };
    try {
      await act(async () => {
        renderer = create(React.createElement(Harness, { room: roomAtStart }));
        await flushAsyncWork(1);
      });
      const inner = () => renderer!.root.findByProps({ 'data-testid': 'room-virtual-inner' });
      expect(inner().findAllByType(roomIntroType)).toHaveLength(1);
      expect(keys()).toEqual([ROOM_INTRO_KEY, '$first']);

      await act(async () => {
        renderer!.update(React.createElement(Harness, { room: roomMidHistory }));
        await flushAsyncWork(1);
      });
      expect(inner().findAllByType(roomIntroType)).toHaveLength(0);
      expect(keys()).toEqual(['$later']);

      pinRows.leading = true;
      await act(async () => {
        renderer!.update(React.createElement(Harness, { room: roomMidHistory }));
        await flushAsyncWork(1);
      });
      expect(inner().findAllByProps({ 'data-testid': 'leading-pin' })).toHaveLength(1);
      expect(keys()).toEqual([ROOM_INTRO_KEY, '$later']);
    } finally {
      pinRows.leading = false;
      act(() => renderer?.unmount());
    }
  });
});
