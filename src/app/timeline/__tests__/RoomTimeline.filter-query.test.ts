// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { RoomEvent } from 'matrix-js-sdk';
import React from 'react';
import { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createDefaultRoomThreadFilterState,
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { MINDROOM_SCHEDULED_TASK_EVENT } from '../../matrix/protocol/scheduledTaskContract';
import {
  readRunningSilentRun,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
} from '../../matrix/protocol/silentScheduleRun';
import {
  applyParsedThreadFilterQuery,
  parseThreadFilterQuery,
  serializeThreadFilterQuery,
} from '../../event-store/threads/threadFilterDsl';
import type { RoomViewMode } from '../../navigation/roomViewMode';
import {
  create,
  flushAsyncWork,
  getRenderedEventIds,
  makeEvent,
  makeRoom,
  roomThreadOverviewType,
  roomTimelineVirtualizerState,
  stateEventsByTypeMock,
  threadStreamingStateMock,
  wrapWithSyncEngine,
} from '../test-utils/RoomTimeline.test.shared';
import { useThreadWritersBackfill } from '../../threads/overview/useThreadWritersBackfill';
import { importBeforeTests } from '../../../test/utils/importBeforeTests';

// The shared harness mocks Matrix ID parsing, so the hook's sender check cannot run here.
vi.mock('../../schedules/useScheduledTaskEvents', () => ({
  useScheduledTaskEvents: () => stateEventsByTypeMock.get(MINDROOM_SCHEDULED_TASK_EVENT) ?? [],
}));
vi.mock('../../event-store/threads/useThreadLastActivityTs', () => ({
  getThreadLastActivityTs: () => 0,
}));

vi.mock('../../threads/overview/useThreadWritersBackfill', () => ({
  useThreadWritersBackfill: vi.fn(),
}));

// This harness exercises surface placement; quiet-run trust and recovery have their own fixtures.
vi.mock('../silentRunPresentation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../silentRunPresentation')>()),
  useRunningSilentRuns: (
    _room: unknown,
    events: Parameters<typeof readRunningSilentRun>[0][],
    threadId: string | null
  ) =>
    events.flatMap((event) => {
      const run = readRunningSilentRun(event);
      return run?.threadId === threadId ? [run] : [];
    }),
}));
vi.mock('../SilentRunLiveCard', () => ({
  SilentRunLiveCard: ({ run }: { run: { id: string } }) =>
    React.createElement('button', { 'data-quiet-target': run.id }, `Working ${run.id}`),
}));

const makeLiveRun = (id: string, ts: number, sender: string) =>
  makeEvent(id, {
    sender,
    ts,
    type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
    content: {
      'io.mindroom.silent_scheduled': true,
      'io.mindroom.suppress_push': true,
      'io.mindroom.stream_status': 'streaming',
      'io.mindroom.scheduled_run': {
        version: 1,
        outcome: 'running',
        task_id: 'plants',
        trigger_event_id: 'opaque-trigger',
        agent_name: 'gardener',
        started_at_ms: ts,
      },
    },
  });

const makeThreadRoom = (extraEvents: ReturnType<typeof makeEvent>[], noRoots: boolean) => {
  const streaming = makeEvent('$streaming-root', { isThreadRoot: true, ts: 1 });
  const scheduled = makeEvent('$scheduled-root', { isThreadRoot: true, ts: 2 });
  const plain = makeEvent('$plain-root', { isThreadRoot: true, ts: 3 });
  threadStreamingStateMock.set(streaming.getId(), true);
  stateEventsByTypeMock.set(
    MINDROOM_SCHEDULED_TASK_EVENT,
    noRoots
      ? []
      : [
          makeEvent('$scheduled-task', {
            type: MINDROOM_SCHEDULED_TASK_EVENT,
            stateKey: 'task-1',
            content: {
              status: 'pending',
              thread_id: scheduled.getId(),
              new_thread: false,
              execute_at: '2999-01-01T00:00:00Z',
            },
          }),
        ]
  );
  const roots = noRoots ? [] : [streaming, scheduled, plain];
  const room = makeRoom({
    liveEvents: [...roots, ...extraEvents],
    threads: roots.map((rootEvent) => ({ id: rootEvent.getId(), rootEvent })),
  });
  (
    room.getUnfilteredTimelineSet() as ReturnType<typeof room.getUnfilteredTimelineSet> & {
      relations?: unknown;
    }
  ).relations = { getChildEventsForEvent: () => undefined };
  return {
    room,
    streamingId: streaming.getId(),
    scheduledId: scheduled.getId(),
    plainId: plain.getId(),
  };
};

const makeHarness = async (
  hasMindroomAgents = true,
  isAgentDm = false,
  extraEvents: ReturnType<typeof makeEvent>[] = [],
  options: { viewMode?: RoomViewMode; noRoots?: boolean } = {}
) => {
  const { RoomTimeline } = await import('../RoomTimeline');
  const onToggleForMe = vi.fn();
  const Harness = ({ room }: { room: ReturnType<typeof makeRoom> }) => {
    const [threadFilterState, setThreadFilterState] = React.useState(() =>
      options.noRoots
        ? createDefaultRoomThreadFilterState('compact')
        : createDefaultThreadFilterState()
    );
    return wrapWithSyncEngine(
      React.createElement(RoomTimeline as never, {
        room,
        summaryMap: new Map(),
        onStoreThreadSummary: vi.fn(),
        threadFilterState,
        threadSortFreezeState: null,
        setThreadSortFreezeState: vi.fn(),
        onSortDirectionChange: vi.fn(),
        onToggleThreadSortFreeze: vi.fn(),
        onToggleForMe,
        onAddTag: vi.fn(),
        onRemoveTag: vi.fn(),
        onReset: vi.fn(),
        onUpdateFilters: (mutate: (state: ThreadFilterState) => ThreadFilterState) =>
          setThreadFilterState(mutate),
        onSearchQueryChange: (searchQuery: string) =>
          setThreadFilterState((prev) =>
            applyParsedThreadFilterQuery(prev, parseThreadFilterQuery(searchQuery))
          ),
        hasMindroomAgents,
        viewMode: options.viewMode ?? (hasMindroomAgents ? 'threaded' : 'compact'),
        isAgentDm,
        editor: {} as never,
      })
    );
  };
  return { ...makeThreadRoom(extraEvents, !!options.noRoots), Harness, onToggleForMe };
};

const setup = async (...args: Parameters<typeof makeHarness>) => {
  const { Harness, ...roomState } = await makeHarness(...args);
  let renderer: ReturnType<typeof create>;
  await act(async () => {
    renderer = create(React.createElement(Harness, { room: roomState.room }));
    await flushAsyncWork();
  });
  const overview = () => renderer.root.findByType(roomThreadOverviewType).props;
  const type = async (query: string) =>
    act(async () => {
      overview().onSearchQueryChange(query);
      await flushAsyncWork();
    });
  const update = async (mutate: (state: ThreadFilterState) => ThreadFilterState) =>
    act(async () => {
      overview().onUpdateFilters(mutate);
      await flushAsyncWork();
    });
  const settle = async () =>
    act(async () => {
      vi.advanceTimersByTime(300);
      await flushAsyncWork(2);
    });
  return { ...roomState, renderer: renderer!, overview, type, update, settle };
};

importBeforeTests(() => import('../RoomTimeline'));

describe('RoomTimeline filter query wiring', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    threadStreamingStateMock.clear();
    stateEventsByTypeMock.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['threaded', 'compact'] as const)(
    'keeps one Working disclosure without sorting it as an ordinary %s row',
    async (viewMode) => {
      const live = makeLiveRun('$room-live', 4, '@mindroom_gardener:example.org');
      const { RoomRowsTimeline } = await import('../RoomRowsTimeline');
      const noRoots = viewMode === 'compact';
      const { renderer, update, settle, streamingId } = await setup(true, false, [live], {
        viewMode,
        noRoots,
      });
      try {
        const progress = () => renderer.root.findAllByProps({ 'data-quiet-target': '$room-live' });
        await settle();
        const { state } = renderer.root.findByType(RoomRowsTimeline).props as React.ComponentProps<
          typeof RoomRowsTimeline
        >;
        expect(state.threadIndex.showCompactRoomView).toBe(false);
        expect(state.threadIndex.roomOverviewOrderActive).toBe(true);
        expect(state.renderableEvents.map((event) => event.getId())).toContain(live.getId());
        expect(state.windowState.threadFilteredEvents.map((event) => event.getId())).not.toContain(
          live.getId()
        );
        if (!noRoots) expect(getRenderedEventIds(renderer)).toContain(streamingId);
        expect(progress()).toHaveLength(1);
        if (!noRoots) {
          expect(state.latestAtTop).toBe(true);
          // Scrolling into older threads should not stack Working above their virtual window.
          roomTimelineVirtualizerState.virtualIndexes = [1, 2];
          await update((prev) => ({ ...prev }));
          expect(getRenderedEventIds(renderer).length).toBeGreaterThan(0);
          expect(progress()).toHaveLength(0);
          roomTimelineVirtualizerState.virtualIndexes = undefined;
          await update((prev) => ({ ...prev }));
          expect(progress()).toHaveLength(1);
        }
        await update((prev) => ({ ...prev, sortDirection: 'asc', streaming: 'include' }));
        expect(progress()).toHaveLength(1);
      } finally {
        roomTimelineVirtualizerState.virtualIndexes = undefined;
        act(() => renderer.unmount());
      }
    }
  );

  it('keeps focus on Working when another run comes and goes', async () => {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    onTestFinished(() => {
      Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
    });
    roomTimelineVirtualizerState.virtualIndexes = [0];
    const first = makeLiveRun('$first-run', 4, '@mindroom_gardener:example.org');
    const second = makeLiveRun('$second-run', 5, '@mindroom_planner:example.org');
    const { Harness, room } = await makeHarness(true, false, [first]);
    const { unmount } = render(React.createElement(Harness, { room }));
    try {
      await act(async () => flushAsyncWork());
      const button = screen.getByRole('button', { name: 'Working $first-run' });
      expect(button.closest('[data-virtual-index="0"]')).not.toBeNull();
      button.focus();
      expect(document.activeElement).toBe(button);

      const timeline = room.getLiveTimeline();
      const events = timeline.getEvents();
      const notify = (removed: boolean) =>
        act(async () => {
          room.__listeners.get(RoomEvent.Timeline)?.(second, room, false, removed, {
            liveEvent: true,
            timeline,
          });
          await flushAsyncWork();
        });
      events.push(second);
      await notify(false);
      expect(screen.getByRole('button', { name: 'Working $second-run' })).toBeTruthy();
      expect(document.activeElement).toBe(button);

      events.splice(events.indexOf(second), 1);
      await notify(true);
      expect(screen.queryByRole('button', { name: 'Working $second-run' })).toBeNull();
      expect(document.activeElement).toBe(button);
    } finally {
      unmount();
    }
  });

  it('passes the For me action to the bar so it can render the button', async () => {
    const { overview, onToggleForMe, renderer } = await setup();
    try {
      expect(overview().onToggleForMe).toBe(onToggleForMe);
    } finally {
      act(() => renderer.unmount());
    }
  });

  it.each([
    ['include', true],
    ['exclude', true],
    ['include', false],
  ] as const)(
    'backfills missing writers for %s without opening People only when agents are present (%s)',
    async (agent, hasMindroomAgents) => {
      const { renderer, update } = await setup(hasMindroomAgents);
      const backfill = vi.mocked(useThreadWritersBackfill);
      try {
        expect(backfill).toHaveBeenLastCalledWith(expect.objectContaining({ fetchMissing: false }));
        await update((prev) => ({ ...prev, agent }));
        expect(backfill).toHaveBeenLastCalledWith(
          expect.objectContaining({ fetchMissing: hasMindroomAgents })
        );
        await update((prev) => ({ ...prev, agent: undefined }));
        expect(backfill).toHaveBeenLastCalledWith(expect.objectContaining({ fetchMissing: false }));
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it('hides the robot and skips agent-triggered writer backfill in agent DMs but still fetches for People', async () => {
    const { renderer, overview, update } = await setup(true, true);
    const backfill = vi.mocked(useThreadWritersBackfill);
    try {
      expect(overview().showAgentsOnlyToggle).toBe(false);
      const count = overview().threadCount;
      expect(count).toBeGreaterThan(0);
      await update((prev) => ({ ...prev, agent: 'include' }));
      expect(overview().threadCount).toBe(count);
      expect(backfill).toHaveBeenLastCalledWith(expect.objectContaining({ fetchMissing: false }));
      await update((prev) => ({ ...prev, people: ['@alice:example.org'] }));
      expect(backfill).toHaveBeenLastCalledWith(expect.objectContaining({ fetchMissing: true }));
    } finally {
      act(() => renderer.unmount());
    }
  });

  it('applies structured DSL filters immediately without a second parse pass', async () => {
    const { overview, renderer, streamingId, scheduledId, plainId, type, settle } = await setup();
    await type('is:streaming OR is:scheduled');
    expect(serializeThreadFilterQuery(overview().state)).toBe('is:streaming OR is:scheduled');
    expect(overview().state).toMatchObject({
      streaming: 'include',
      scheduled: 'include',
      statusMode: 'or',
    });
    expect(overview().threadCount).toBe(2);
    await settle();
    expect(overview().threadCount).toBe(2);
    expect(getRenderedEventIds(renderer)).toEqual([scheduledId, streamingId]);
    expect(getRenderedEventIds(renderer)).not.toContain(plainId);
  });

  it('clearing the bar clears parsed status and tag chip state immediately', async () => {
    const { overview, type, settle } = await setup();
    await type('is:streaming OR is:scheduled tag:bug');
    expect(overview().state).toMatchObject({
      streaming: 'include',
      scheduled: 'include',
      statusMode: 'or',
    });
    expect(serializeThreadFilterQuery(overview().state)).toBe(
      'is:streaming OR is:scheduled tag:bug'
    );
    expect([...overview().state.tags]).toEqual([['bug', 'include']]);

    await type('');
    expect(overview().state).toMatchObject({
      streaming: 'any',
      scheduled: 'any',
      statusMode: 'and',
    });
    expect(serializeThreadFilterQuery(overview().state)).toBe('');
    expect([...overview().state.tags]).toEqual([]);

    await settle();
    expect(overview().threadCount).toBe(3);
  });

  it('applies Time without replacing the tags expressed in search', async () => {
    const { overview, update, type } = await setup();
    await type('tag:bug');
    const time = { kind: 'within', days: 7 } as const;
    await update((prev) => ({ ...prev, time }));
    expect(overview().state.time).toEqual(time);
    expect(serializeThreadFilterQuery(overview().state)).toBe('tag:bug');
    expect([...overview().state.tags]).toEqual([['bug', 'include']]);
  });

  it('preserves unsupported OR text without silently turning it into active chips', async () => {
    const { overview, type, settle } = await setup();
    await type('tag:a OR tag:b');
    expect(serializeThreadFilterQuery(overview().state)).toBe('tag:a OR tag:b');
    expect(overview().state).toMatchObject({
      statusMode: 'and',
      streaming: 'any',
      scheduled: 'any',
    });
    await settle();
    expect(overview().threadCount).toBe(3);
  });
});
