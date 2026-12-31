import React from 'react';
import { Direction, MatrixEvent, RoomEvent } from 'matrix-js-sdk';
import { act } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import {
  create,
  createControlledRoomTimelineHarness,
  flushAsyncWork,
  getRenderedEventIds,
  isTimelineAtLiveEndMock,
  makeEvent,
  makeRoom,
  makeTimeline,
  matrixClientMock,
  roomThreadOverviewType,
  type ViewModeControl,
  virtualPaginatorState,
} from '../test-utils/RoomTimeline.test.shared';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';
import { deferred } from '../../threads/open/test-utils/deferred';
import { openCachedRoomPermalink } from '../roomCachedPermalink';

vi.mock('../roomCachedPermalink', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../roomCachedPermalink')>()),
  openCachedRoomPermalink: vi.fn(),
}));
vi.mock('../../event-store/sdk/roomHistoryPageSdk', () => ({
  paginateRoomHistory: (
    mx: { paginateEventTimeline: (edge: unknown, opts: object) => Promise<boolean> },
    _room: unknown,
    edge: unknown,
    backwards: boolean,
    limit: number
  ) => mx.paginateEventTimeline(edge, { backwards, limit }),
}));

importBeforeTests(() => import('../RoomTimeline'));

const makeHistory = (count: number) =>
  Array.from({ length: count }, (_, i) => makeEvent(`$e${i}`, { ts: (i + 1) * 2 }));
const recordRoom = async (
  room: ReturnType<typeof makeRoom>,
  eventId?: string,
  initialViewMode?: 'classic'
) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const Harness = createControlledRoomTimelineHarness(RoomTimeline as never);
  const viewModeControl: ViewModeControl = {};
  let visible = true;
  let renderer!: ReturnType<typeof create>;
  const commits: Array<{ phase: string; range?: { start: number; end: number }; ids: string[] }> =
    [];
  let phase = '';
  const onRender = () => {
    if (!phase || !visible) return;
    const ids = getRenderedEventIds(renderer);
    const cards = !ids.length && renderer.root.findAllByType(roomThreadOverviewType).length > 0;
    commits.push({
      phase,
      range: cards ? undefined : virtualPaginatorState.lastOptions?.range,
      ids,
    });
  };
  const tree = () =>
    // eslint-disable-next-line react/no-children-prop -- Activity requires children in its props type.
    React.createElement(React.Activity, {
      mode: visible ? 'visible' : 'hidden',
      children: React.createElement(
        React.Profiler,
        { id: 'rows', onRender },
        React.createElement(Harness, { room, eventId, initialViewMode, viewModeControl })
      ),
    });
  await act(async () => {
    renderer = create(tree());
    await flushAsyncWork();
  });
  return {
    renderer,
    commits,
    settle: async (nextPhase: string, publish: () => void) => {
      phase = nextPhase;
      await act(async () => {
        publish();
        await flushAsyncWork();
      });
    },
    show: async (
      nextPhase: string,
      next: { eventId?: string; visible?: boolean; mode?: 'compact' | 'threaded' | 'classic' } = {}
    ) => {
      phase = nextPhase;
      await act(async () => {
        if ('eventId' in next) eventId = next.eventId;
        if (next.visible !== undefined) visible = next.visible;
        if (next.mode) viewModeControl.setViewMode?.(next.mode);
        renderer.update(tree());
        await flushAsyncWork();
      });
    },
    mountWindow: (start: number, end: number) =>
      act(() => virtualPaginatorState.lastOptions?.onRangeChange({ start, end })),
  };
};

it.each(['cached', 'delayed'] as const)(
  'keeps the old range until Jump to Time opens a %s target in Classic',
  async (kind) => {
    const liveTimeline = makeTimeline([makeEvent('$live')]);
    const old = makeTimeline(makeHistory(480));
    const target = '$other105';
    const detached = makeTimeline(
      Array.from({ length: 480 }, (_, i) => makeEvent(`$other${i}`, { ts: i + 1 }))
    );
    const timelinesByEventId = new Map([['$e100', old]]);
    const room = Object.assign(makeRoom({ liveTimeline, timelinesByEventId }), {
      getTimelineForEvent: (id: string) => (id === '$e100' ? old : undefined),
    });
    matrixClientMock.getEventTimeline.mockResolvedValue(old);
    const probe = await recordRoom(room, '$e100');
    probe.mountWindow(0, 200);
    expect(getRenderedEventIds(probe.renderer)[0]).toBe('$e0');
    const lookup = deferred<typeof detached>();
    if (kind === 'cached') {
      const saved = new MatrixEvent({
        event_id: target,
        type: 'm.room.message',
        origin_server_ts: 106,
        sender: '@alice:example.org',
        room_id: room.roomId,
        content: { body: 'cached', msgtype: 'm.text' },
      });
      Object.assign(room, { getKnownEvent: (id: string) => (id === target ? saved : undefined) });
      vi.mocked(openCachedRoomPermalink).mockImplementationOnce(
        async (_mx, _room, _lease, _id, _current, _renderable, show) =>
          show({ event: saved, release: () => undefined })
      );
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    } else {
      matrixClientMock.getEventTimeline.mockReturnValue(lookup.promise);
    }
    try {
      await probe.show('open target', { eventId: target, mode: 'classic' });
    } finally {
      if (kind === 'cached') Reflect.deleteProperty(navigator, 'onLine');
    }
    if (kind === 'cached') {
      expect(openCachedRoomPermalink).toHaveBeenCalled();
    } else {
      expect(probe.commits.every(({ ids }) => !ids.includes(target))).toBe(true);
      await probe.settle('lookup settled', () => {
        timelinesByEventId.set(target, detached);
        lookup.resolve(detached);
      });
    }
    const firstTarget = probe.commits.findIndex(({ ids }) => ids.includes(target));
    expect(firstTarget).toBeGreaterThan(0);
    for (const { range, ids } of probe.commits.slice(0, firstTarget)) {
      expect(range).toEqual({ start: 0, end: 200 });
      expect([ids[0], ids.at(-1)]).toEqual(['$e0', '$e199']);
    }
    for (const { range, ids } of probe.commits.slice(firstTarget)) {
      expect(range).toEqual({ start: 0, end: kind === 'cached' ? 1 : 305 });
      expect(ids).toContain(target);
    }
  }
);

it.each([
  { transition: 'Jump to Time', replies: false },
  { transition: 'Jump to Time', replies: true },
  { transition: 'a plain view switch', replies: false },
  { transition: 'a plain view switch', replies: true },
])(
  'keeps the widened live extent entering Classic via $transition (replies: $replies)',
  async ({ transition, replies }) => {
    const liveRows = makeHistory(300);
    const liveTimeline = makeTimeline(liveRows);
    const timelinesByEventId = new Map<string, typeof liveTimeline>();
    const room = makeRoom({ liveTimeline, timelinesByEventId });
    if (replies) {
      const root = liveRows[50]!;
      Object.assign(room.createThread(root.getId(), root), {
        liveTimeline: makeTimeline([
          makeEvent('$reply1', { ts: 213, threadRootId: root.getId() }),
          makeEvent('$reply2', { ts: 315, threadRootId: root.getId() }),
        ]),
      });
    }
    const probe = await recordRoom(room);
    expect(virtualPaginatorState.lastOptions?.range).toEqual({ start: 100, end: 300 });
    probe.mountWindow(0, 300);
    expect(getRenderedEventIds(probe.renderer)).toEqual(liveRows.map((row) => row.getId()));

    const eventId = transition === 'Jump to Time' ? '$target' : undefined;
    const lookup = deferred<typeof liveTimeline>();
    matrixClientMock.getEventTimeline.mockReturnValue(lookup.promise);
    await probe.show('enter Classic', { mode: 'classic', eventId });

    expect(probe.commits.length).toBeGreaterThan(0);
    for (const { range, ids } of probe.commits) {
      if (replies) {
        expect(range).toEqual({ start: 2, end: 302 });
        expect([ids[0], ids.at(-1)]).toEqual(['$e2', '$e299']);
        expect(ids).toEqual(expect.arrayContaining(['$reply1', '$reply2']));
      } else {
        expect(range).toEqual({ start: 0, end: 300 });
        expect(ids).toEqual(liveRows.map((row) => row.getId()));
      }
    }
    if (eventId) {
      expect(matrixClientMock.getEventTimeline).toHaveBeenCalledWith(
        room.getUnfilteredTimelineSet(),
        eventId
      );
      await probe.settle('lookup settled', () => {
        const detached = makeTimeline([
          makeEvent(eventId, { ts: 1000 }),
          ...Array.from({ length: 4 }, (_, i) => makeEvent(`$context${i}`, { ts: 1001 + i })),
        ]);
        timelinesByEventId.set(eventId, detached);
        lookup.resolve(detached);
      });
      expect(getRenderedEventIds(probe.renderer)).toContain(eventId);
    }
  }
);

it('drops a Classic reply boundary on return from Compact while a forward page settles', async () => {
  const liveTimeline = makeTimeline([makeEvent('$live')]);
  const rows = makeHistory(260);
  const history = makeTimeline(rows, { forwardToken: 'next' });
  const room = makeRoom({ liveTimeline, timelinesByEventId: new Map([['$e105', history]]) });
  const root = rows[50]!;
  Object.assign(room.createThread(root.getId(), root), {
    liveTimeline: makeTimeline([makeEvent('$reply', { ts: 213, threadRootId: root.getId() })]),
  });
  matrixClientMock.getEventTimeline.mockResolvedValue(history);
  const probe = await recordRoom(room, '$e105', 'classic');
  await probe.show('remove address', { eventId: undefined });
  probe.mountWindow(106, rows.length + 1);
  expect(getRenderedEventIds(probe.renderer)[0]).toBe('$reply');
  const request = deferred<boolean>();
  matrixClientMock.paginateEventTimeline.mockReturnValueOnce(request.promise);
  act(() => {
    void virtualPaginatorState.lastOptions?.onEnd?.(false);
  });
  expect(matrixClientMock.paginateEventTimeline).toHaveBeenCalledWith(
    history,
    expect.objectContaining({ backwards: false })
  );
  probe.commits.length = 0;
  await probe.show('compact cards', { mode: 'compact' });
  await probe.show('natural while pending', { mode: 'threaded' });
  await probe.settle('page settled', () => {
    rows.push(makeEvent('$paged', { ts: 522 }));
    history.setPaginationToken(null, Direction.Forward);
    request.resolve(true);
  });
  const compact = probe.commits.filter(({ phase }) => phase === 'compact cards');
  expect(compact.length).toBeGreaterThan(0);
  for (const { range, ids } of compact) {
    expect(range).toBeUndefined();
    expect(ids).toEqual([]);
  }
  const natural = probe.commits.slice(compact.length);
  expect(natural[0]?.range).toEqual({ start: 106, end: 260 });
  expect(natural[0]?.ids[0]).toBe('$e106');
  for (const { range, ids } of natural.slice(1)) {
    expect(range).toEqual({ start: 0, end: 1 });
    expect(ids).toEqual(['$live']);
  }
  expect(getRenderedEventIds(probe.renderer)).toEqual(['$live']);
});

it('keeps an addressed window historical after resuming across a limited sync', async () => {
  const rows = makeHistory(260);
  const liveTimeline = makeTimeline(rows);
  const eventId = '$e65';
  const room = makeRoom({ liveTimeline, timelinesByEventId: new Map([[eventId, liveTimeline]]) });
  const set = room.getUnfilteredTimelineSet();
  matrixClientMock.getEventTimeline.mockResolvedValue(liveTimeline);
  const { isTimelineAtLiveEnd } = await vi.importActual<
    typeof import('../../event-store/timeline/timelineScrollUtils')
  >('../../event-store/timeline/timelineScrollUtils');
  isTimelineAtLiveEndMock.mockImplementation(isTimelineAtLiveEnd);
  const probe = await recordRoom(room, eventId);
  probe.mountWindow(40, 260);
  expect(getRenderedEventIds(probe.renderer)).toContain(eventId);
  expect(isTimelineAtLiveEndMock).toHaveBeenLastCalledWith(
    expect.objectContaining({ liveTimelineLinked: true, rangeAtEnd: true })
  );
  await probe.show('hide', { visible: false });
  const next = makeTimeline([makeEvent('$new', { ts: 600 })], { backwardToken: 'from-sync' });
  Object.assign(next, { getTimelineSet: () => set });
  vi.spyOn(set, 'getLiveTimeline').mockReturnValue(next);
  await act(async () => {
    room.__listeners.get(RoomEvent.TimelineReset)?.(room, set);
    await flushAsyncWork();
  });
  await probe.show('resume', { visible: true });
  const arrival = makeEvent('$arrival', { ts: 700 });
  act(() => {
    next.getEvents().push(arrival);
    room.__listeners.get(RoomEvent.Timeline)?.(arrival, room, false, false, {
      timeline: next,
      liveEvent: true,
    });
  });
  expect(getRenderedEventIds(probe.renderer)).toContain(eventId);
  expect(getRenderedEventIds(probe.renderer)).not.toContain('$arrival');
  expect(probe.commits.length).toBeGreaterThan(0);
  for (const { range, ids } of probe.commits) {
    expect(range).toEqual({ start: 40, end: 260 });
    expect(ids).toEqual(rows.slice(40, 260).map((row) => row.getId()));
  }
  expect(isTimelineAtLiveEndMock).toHaveBeenLastCalledWith(
    expect.objectContaining({ liveTimelineLinked: false, rangeAtEnd: true })
  );
});
