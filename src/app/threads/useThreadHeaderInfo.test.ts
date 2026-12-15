import React from 'react';
import { EventEmitter } from 'events';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import slot from '../matrix/protocol/__fixtures__/schedule-slot.json';
import {
  MINDROOM_SCHEDULED_SLOT_EVENT,
  MINDROOM_SCHEDULED_TASK_EVENT,
} from '../matrix/protocol/scheduledTaskContract';
import { useThreadHeaderInfo, type ThreadHeaderInfo } from './useThreadHeaderInfo';
import { useStateEvents } from '../matrix/hooks/useStateEvents';

vi.mock('../matrix/hooks/useStateEvents', () => ({
  useStateEvents: vi.fn(),
}));

vi.mock('../event-store/threads/useThreadEventRefresh', () => ({
  useThreadEventRefresh: () => undefined,
}));

const mockedUseStateEvents = vi.mocked(useStateEvents);
const emptyEvents: MatrixEvent[] = [];
const noEvents = () => emptyEvents;

const advance = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

const makeSummaryEvent = (body: string, generatedAt: string, eventId: string) =>
  new MatrixEvent({
    content: {
      msgtype: 'm.notice',
      body,
      'io.mindroom.thread_summary': {
        version: 1,
        summary: body,
        generated_at: generatedAt,
      },
    },
    event_id: eventId,
    origin_server_ts: Date.parse(generatedAt),
    room_id: '!room:example.org',
    sender: '@agent:example.org',
    type: 'm.room.message',
  });

const makeScheduledTaskEvent = (
  {
    status = 'pending',
    threadId,
    newThread = false,
    executeAt,
    scheduledAt,
    cronDescription,
  }: {
    status?: string;
    threadId?: string | null;
    newThread?: boolean;
    executeAt?: string;
    scheduledAt?: string;
    cronDescription?: string;
  },
  stateKey: string
) =>
  new MatrixEvent({
    content: {
      status,
      thread_id: threadId,
      new_thread: newThread,
      execute_at: executeAt,
      scheduled_at: scheduledAt,
      cron_description: cronDescription,
    },
    event_id: `$${stateKey}`,
    origin_server_ts: 1,
    room_id: '!room:example.org',
    sender: '@mindroom_router:example.org',
    state_key: stateKey,
    type: MINDROOM_SCHEDULED_TASK_EVENT,
  });

const dailyCron = { minute: '0', hour: '9', day: '*', month: '*', weekday: '*' };

const makeSlot = (key: string, executeAt: string | null, threadId = '$root') =>
  new MatrixEvent({
    ...slot,
    room_id: '!room:example.org',
    state_key: `v1:${key.repeat(16)}`,
    event_id: `$slot-${key}`,
    content: {
      ...slot.content,
      task_id: `s1_${key.repeat(16)}_ABC_DEFGHIJKLMNO`,
      cron_description: executeAt === null ? 'At 09:00' : null,
      workflow: JSON.stringify({
        room_id: '!room:example.org',
        thread_id: threadId,
        schedule_type: executeAt === null ? 'cron' : 'once',
        execute_at: executeAt,
        cron_schedule: executeAt === null ? dailyCron : null,
        message: 'Check the example',
        description: 'Check the example',
        created_by: '@alice:example.org',
      }),
    },
  });

type HarnessProps = {
  room: Room;
  threadId?: string;
  onRender: (value: ThreadHeaderInfo) => void;
};

function Harness({ room, threadId, onRender }: HarnessProps) {
  onRender(useThreadHeaderInfo(room, threadId));
  return null;
}

const renderHookHarness = (
  room: Room,
  threadId: string | undefined,
  getEvents: () => MatrixEvent[],
  getSlots = noEvents
): {
  getSnapshot: () => ThreadHeaderInfo;
  update: () => void;
  renderer: ReactTestRenderer;
} => {
  let latestSnapshot: ThreadHeaderInfo | undefined;
  let renderer!: ReactTestRenderer;
  mockedUseStateEvents.mockImplementation((_room, type) =>
    type === MINDROOM_SCHEDULED_TASK_EVENT
      ? getEvents()
      : type === MINDROOM_SCHEDULED_SLOT_EVENT
        ? getSlots()
        : emptyEvents
  );

  const onRender = (value: ThreadHeaderInfo) => {
    latestSnapshot = value;
  };

  act(() => {
    renderer = create(React.createElement(Harness, { room, threadId, onRender }));
  });

  return {
    getSnapshot: () => {
      if (!latestSnapshot) {
        throw new Error('Hook snapshot was not captured');
      }
      return latestSnapshot;
    },
    update: () => {
      act(() => {
        renderer.update(React.createElement(Harness, { room, threadId, onRender }));
      });
    },
    renderer,
  };
};

type MockThread = {
  rootEvent: MatrixEvent;
  events: MatrixEvent[];
  timeline: MatrixEvent[];
};

type MockRoom = Room &
  EventEmitter & {
    thread: MockThread;
    setThread: (thread: MockThread | undefined) => void;
  };

const createThread = (threadRootId = '$root') => {
  const rootEvent = new MatrixEvent({
    content: { body: 'Root message', msgtype: 'm.text' },
    event_id: threadRootId,
    origin_server_ts: 1,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    type: 'm.room.message',
  });
  const olderSummary = makeSummaryEvent('Older summary', '2026-04-04T18:00:00.000Z', '$summary-1');
  const latestSummary = makeSummaryEvent(
    'Latest summary',
    '2026-04-04T18:10:00.000Z',
    '$summary-2'
  );
  const replyTimelineEvent = new MatrixEvent({
    content: { body: 'Thread reply', msgtype: 'm.text' },
    event_id: '$reply',
    origin_server_ts: 1,
    room_id: '!room:example.org',
    sender: '@bob:example.org',
    type: 'm.room.message',
  });

  return {
    rootEvent,
    replyLookupEvent: {
      getId: () => '$reply',
      threadRootId,
    },
    thread: {
      rootEvent,
      events: [olderSummary, replyTimelineEvent, latestSummary],
      timeline: [olderSummary, replyTimelineEvent, latestSummary],
    },
  };
};

const createRoom = ({
  threadRootId = '$root',
  replyEventId,
  threadInitiallyAvailable = true,
}: {
  threadRootId?: string;
  replyEventId?: string;
  threadInitiallyAvailable?: boolean;
} = {}): MockRoom => {
  const { rootEvent, replyLookupEvent, thread } = createThread(threadRootId);
  const emitter = new EventEmitter();
  let currentThread = threadInitiallyAvailable ? thread : undefined;

  return Object.assign(emitter, {
    roomId: '!room:example.org',
    myUserId: '@alice:example.org',
    thread,
    setThread: (nextThread: MockThread | undefined) => {
      currentThread = nextThread;
    },
    getThread: vi.fn((eventId: string) => (eventId === threadRootId ? currentThread : undefined)),
    findEventById: vi.fn((eventId: string) => {
      if (eventId === (replyEventId ?? '$reply')) return replyLookupEvent;
      if (eventId === threadRootId) return rootEvent;
      return undefined;
    }),
  }) as unknown as MockRoom;
};

const renderSlotHeader = (getSlots: () => MatrixEvent[]) =>
  renderHookHarness(createRoom(), '$root', noEvents, getSlots);

describe('useThreadHeaderInfo', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-04T18:00:00.000Z'));
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves a reply event id to the canonical thread root for scheduled task state', () => {
    const room = createRoom({ replyEventId: '$reply-event' });
    const { getSnapshot, renderer } = renderHookHarness(room, '$reply-event', () => [
      makeScheduledTaskEvent(
        {
          threadId: '$root',
          executeAt: '2026-04-04T18:15:00.000Z',
        },
        'task-1'
      ),
    ]);

    expect(getSnapshot()).toMatchObject({
      scheduledTaskCount: 1,
      nextScheduledTs: Date.parse('2026-04-04T18:15:00.000Z'),
      scheduledDisplayText: 'in 15m',
    });
    expect(room.findEventById).toHaveBeenCalledWith('$reply-event');

    renderer.unmount();
  });

  it('returns empty scheduled metadata when there are no pending tasks', () => {
    const room = createRoom({ threadInitiallyAvailable: false });
    const { getSnapshot, renderer } = renderHookHarness(room, '$root', () => []);

    expect(getSnapshot()).toMatchObject({
      scheduledTaskCount: 0,
      nextScheduledTs: undefined,
      scheduledDisplayText: undefined,
    });

    renderer.unmount();
  });

  it('displays the backend cron description for one recurring task', () => {
    const room = createRoom();
    const { getSnapshot, renderer } = renderHookHarness(room, '$root', () => [
      makeScheduledTaskEvent(
        {
          threadId: '$root',
          cronDescription: 'At 09:00',
        },
        'task-1'
      ),
    ]);

    expect(getSnapshot()).toMatchObject({
      scheduledTaskCount: 1,
      nextScheduledTs: undefined,
      cronDescription: 'At 09:00',
      scheduledDisplayText: 'At 09:00',
    });

    renderer.unmount();
  });

  it('counts scheduled tasks and picks the earliest future execution time', () => {
    const room = createRoom();
    const { getSnapshot, renderer } = renderHookHarness(room, '$root', () => [
      makeScheduledTaskEvent(
        {
          threadId: '$root',
          scheduledAt: '2026-04-04T18:03:45.000Z',
        },
        'task-1'
      ),
      makeScheduledTaskEvent(
        {
          threadId: '$root',
          executeAt: '2026-04-04T18:15:00.000Z',
        },
        'task-2'
      ),
      makeScheduledTaskEvent(
        {
          threadId: '$root',
          newThread: true,
          executeAt: '2026-04-04T18:02:00.000Z',
        },
        'task-3'
      ),
      makeScheduledTaskEvent(
        {
          status: 'completed',
          threadId: '$root',
          executeAt: '2026-04-04T18:01:00.000Z',
        },
        'task-4'
      ),
    ]);

    expect(getSnapshot()).toMatchObject({
      scheduledTaskCount: 2,
      nextScheduledTs: Date.parse('2026-04-04T18:03:45.000Z'),
      scheduledDisplayText: 'in 3m 45s',
    });

    renderer.unmount();
  });

  it.each([false, true])(
    'expires mixed schedules without state updates (once first: %s)',
    (onceFirst) => {
      const cron = makeSlot('c', null);
      const first = makeSlot('a', '2026-04-04T18:00:02.000Z');
      const last = makeSlot('b', '2026-04-04T18:00:05.000Z');
      const slots = [
        ...(onceFirst ? [first, cron, last] : [cron, first, last]),
        makeSlot('d', '2026-04-04T18:00:01.000Z', '$other'),
        makeSlot('e', '2026-04-04T18:00:10.000Z', '$other'),
      ];
      const { getSnapshot, renderer } = renderSlotHeader(() => slots);
      onTestFinished(() => {
        act(() => renderer.unmount());
      });

      const initial = getSnapshot();
      expect(initial.scheduledDisplayText).toBe('3 scheduled tasks');
      advance(1_000);
      expect(getSnapshot()).toBe(initial);
      advance(1_000);
      expect(getSnapshot().scheduledDisplayText).toBe('2 scheduled tasks');
      expect(vi.getTimerCount()).toBe(1);
      advance(3_000);
      expect(getSnapshot()).toMatchObject({
        scheduledTaskCount: 1,
        scheduledDisplayText: 'At 09:00',
      });
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it('clears superseded schedule deadlines on state replacement and unmount', () => {
    const cron = makeSlot('c', null);
    let slots = [cron, makeSlot('a', '2026-04-04T18:00:02.000Z')];
    const { getSnapshot, update, renderer } = renderSlotHeader(() => slots);
    try {
      slots = [cron, makeSlot('a', '2026-04-04T18:00:05.000Z')];
      update();
      const replacement = getSnapshot();
      expect(replacement.scheduledDisplayText).toBe('2 scheduled tasks');
      expect(vi.getTimerCount()).toBe(1);
      advance(2_000);
      expect(getSnapshot()).toBe(replacement);
    } finally {
      act(() => renderer.unmount());
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('updates the countdown text as time advances', () => {
    const slots = [makeSlot('a', '2026-04-04T18:03:45.000Z')];
    const { getSnapshot, renderer } = renderSlotHeader(() => slots);
    onTestFinished(() => {
      act(() => renderer.unmount());
    });

    expect(getSnapshot().scheduledDisplayText).toBe('in 3m 45s');
    expect(vi.getTimerCount()).toBe(1);
    advance(1_000);
    expect(getSnapshot().scheduledDisplayText).toBe('in 3m 44s');
  });
});
