// @vitest-environment jsdom

import React from 'react';
import { act, create } from 'react-test-renderer';
import { Provider, createStore } from 'jotai';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type Mocked,
} from 'vitest';
import { RelationType } from 'matrix-js-sdk/lib/@types/event';
import { MatrixEventEvent, type MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import {
  createClient,
  EventStatus,
  PendingEventOrdering,
  ReceiptType,
  RoomEvent,
  Room as SdkRoom,
  RoomStateEvent,
  MatrixEvent as StateMatrixEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { FeatureSupport, ThreadEvent, Thread } from 'matrix-js-sdk/lib/models/thread';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import slot from '../../../matrix/protocol/__fixtures__/schedule-slot.json';
import { MINDROOM_SCHEDULED_TASK_EVENT } from '../../../matrix/protocol/scheduledTaskContract';
import { allRoomsAtom } from '../../../matrix/state/roomList';
import { getThreadUnread } from '../../../event-store/threads/roomThreadList';
import { markClientClosed, onClientClose } from '../../../matrix/client/closeClient';
import { getMainTimelineReadTs } from '../../../matrix/mainTimelineRead';
import { keepUnthreadedReceiptEvents } from '../../../matrix/receiptReadTs';
import {
  clearSeenThreadRoots,
  isSeenThreadRoot,
  rememberSeenThreadRoot,
} from '../../../matrix/seenThreadRoots';
import { clearThreadReceiptTargets } from '../../../matrix/threadReceiptTargets';
import * as cacheDb from '../../../event-store/cache/db';
import * as eventRepository from '../../../event-store/cache/eventRepository';
import * as historyStack from '../../../routes/historyStack';
import { getHomeRoomPath } from '../../../routes/pathUtils';
import { makeRecentThreadsAtom } from '../../../event-store/threads/recentThreads';
import {
  clearThreadSummarySharedState,
  ensureThreadSummaryStateLoaded,
  storeThreadSummaryInState,
} from '../../../event-store/threads/threadSummaryState';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
  RESOLVED_TAG,
  SNOOZED_TAG,
} from '../../../event-store/threads/threadTags';
import {
  getPendingThreadTagRootIds,
  hasPendingThreadTags,
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
} from '../../tags/threadTagPending';
import { setRoomEventPinned } from '../../../event-store/threads/threadPinning';
import { partitionLiveThreadWorkflow } from '../../page/liveThreadWorkflow';
import { entrySearchText } from '../../all/allThreads.test.shared';
import { useCrossRoomThreadIndex } from '../useCrossRoomThreadIndex';
import { crossRoomThreadIndexAtom, getCrossRoomThreadIndexKey } from '../crossRoomThreadIndex';
import { isCrossRoomThreadEntryEligible } from '../crossRoomThreadOrder';
import { threadBoardColumn } from '../../board/threadBoardColumns';
import {
  PowerLevelsContextProvider,
  getPowersLevelFromMatrixEvent,
} from '../../../matrix/hooks/usePowerLevels';
import { deferred } from '../../open/test-utils/deferred';
import { markThreadAsRead, markThreadFinishAsRead } from '../../../notifications/readReceipts';
import { writeThreadTag } from '../../tags/useMutateThreadTags';
import { useRoomThreadResolutionMap } from '../../tags/useRoomThreadTags';
import { useThreadTags } from '../../tags/useThreadTags';

const { matrixClientMock, activeSessionMock } = vi.hoisted(() => ({
  matrixClientMock: vi.fn(),
  activeSessionMock: vi.fn(),
}));

vi.mock('../../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: matrixClientMock,
}));

vi.mock('../../../i18n/i18n', async () => ({
  default: (await import('i18next')).default,
}));

vi.mock('../../../matrix/session/useSessionStore', () => ({
  useActiveSession: activeSessionMock,
}));

type ListenerMap = Map<unknown, Set<(...args: any[]) => void>>;

const addListener = (listeners: ListenerMap, event: unknown, handler: (...args: any[]) => void) => {
  const eventListeners = listeners.get(event) ?? new Set();
  eventListeners.add(handler);
  listeners.set(event, eventListeners);
};

const removeListener = (
  listeners: ListenerMap,
  event: unknown,
  handler: (...args: any[]) => void
) => {
  listeners.get(event)?.delete(handler);
};

const emit = (listeners: ListenerMap, event: unknown, ...args: unknown[]) => {
  listeners.get(event)?.forEach((handler) => handler(...args));
};

const makeEvent = ({
  id,
  body = 'Root',
  content,
  eventType = 'm.room.message',
  sender = '@alice:example.org',
  threadRootId,
  relation,
  roomId,
  replacingEvent,
  status = null,
  ts = 100,
}: {
  id: string;
  body?: string;
  content?: Record<string, unknown>;
  eventType?: string;
  sender?: string;
  threadRootId?: string;
  relation?: { rel_type: string; event_id: string };
  roomId?: string;
  replacingEvent?: () => MatrixEvent | undefined;
  status?: unknown;
  ts?: number;
}): MatrixEvent => {
  const eventContent = content ?? { msgtype: 'm.text', body };
  const eventRelation =
    relation ??
    (threadRootId ? { rel_type: RelationType.Thread, event_id: threadRootId } : undefined);
  const event = {
    status,
    threadRootId,
    getId: () => id,
    getRoomId: () => roomId,
    getSender: () => sender,
    getTs: () => ts,
    getType: () => eventType,
    getContent: () => eventContent,
    getUnsigned: () => ({}),
    getRelation: () => eventRelation,
    isRelation: (relationType: string) => eventRelation?.rel_type === relationType,
    isSending: () => event.status !== undefined && event.status !== null,
    isRedacted: () => false,
    isRedaction: () => false,
    replacingEvent: () => replacingEvent?.(),
  } as MatrixEvent & { status: unknown };
  return event;
};

const makeTimelineSet = (events: MatrixEvent[]) => ({
  relations: {
    getChildEventsForEvent: () => undefined,
  },
  getLiveTimeline: () => ({
    getEvents: () => events,
    getNeighbouringTimeline: () => undefined,
  }),
});

const makeThread = (root: MatrixEvent, replies: MatrixEvent[] = []): Thread =>
  ({
    rootEvent: root,
    events: replies,
    timeline: replies,
    length: replies.length,
    lastReply: () => null,
    getUnfilteredTimelineSet: () => makeTimelineSet([root, ...replies]),
  }) as unknown as Thread;

const makeRoom = (
  roomId = '!room:example.org',
  {
    rootId = '$root',
    rootBody = 'Root',
    rootContent,
    rootReplacingEvent,
    replies = [],
    relationEvents = [],
  }: {
    rootId?: string;
    rootBody?: string;
    rootContent?: Record<string, unknown>;
    rootReplacingEvent?: () => MatrixEvent | undefined;
    replies?: MatrixEvent[];
    relationEvents?: MatrixEvent[];
  } = {}
) => {
  const root = makeEvent({
    id: rootId,
    body: rootBody,
    content: rootContent,
    roomId,
    replacingEvent: rootReplacingEvent,
  });
  const thread = makeThread(root, replies);
  const eventMap = new Map<string, MatrixEvent>([
    [rootId, root],
    ...replies.map((reply): [string, MatrixEvent] => [reply.getId() ?? '', reply]),
  ]);
  const listeners: ListenerMap = new Map();
  const room = {
    roomId,
    name: 'Room',
    currentState: { getStateEvents: () => [] },
    getMyMembership: vi.fn(() => 'join'),
    isSpaceRoom: vi.fn(() => false),
    getLastActiveTimestamp: vi.fn(() => 100),
    getThreads: vi.fn(() => [thread]),
    getThread: vi.fn((threadRootId: string) => (threadRootId === rootId ? thread : null)),
    findEventById: vi.fn((eventId: string) => eventMap.get(eventId)),
    getMember: vi.fn(() => undefined),
    getEventReadUpTo: vi.fn(() => undefined),
    getLiveTimeline: vi.fn(() => ({
      getState: () => ({
        getStateEvents: () => [],
      }),
    })),
    getUnfilteredTimelineSet: vi.fn(() => makeTimelineSet([root, ...replies])),
    relations: {
      getAllChildEventsForEvent: vi.fn((eventId: string) =>
        eventId === rootId ? relationEvents : []
      ),
    },
    on: vi.fn((event: unknown, handler: (...args: any[]) => void) =>
      addListener(listeners, event, handler)
    ),
    removeListener: vi.fn((event: unknown, handler: (...args: any[]) => void) =>
      removeListener(listeners, event, handler)
    ),
    emit: (event: unknown, ...args: unknown[]) => emit(listeners, event, ...args),
  } as unknown as Mocked<Room> & { emit: (event: unknown, ...args: unknown[]) => void };

  return { room, root, thread };
};

const makeRoomWithThreads = (
  roomId: string,
  threadRoots: Array<{ id: string; body: string; sender?: string }>
) => {
  const roots = threadRoots.map(({ id, body, sender }) =>
    makeEvent({ id, body, roomId, ...(sender && { sender }) })
  );
  const threads = roots.map((root) => makeThread(root));
  const eventMap = new Map<string, MatrixEvent>(
    roots.map((root): [string, MatrixEvent] => [root.getId() ?? '', root])
  );
  const listeners: ListenerMap = new Map();
  const room = {
    roomId,
    name: 'Room',
    currentState: { getStateEvents: () => [] },
    getMyMembership: vi.fn(() => 'join'),
    isSpaceRoom: vi.fn(() => false),
    getLastActiveTimestamp: vi.fn(() => 100),
    getThreads: vi.fn(() => threads),
    getThread: vi.fn((threadRootId: string) => {
      const index = roots.findIndex((root) => root.getId() === threadRootId);
      return index >= 0 ? threads[index] : null;
    }),
    findEventById: vi.fn((eventId: string) => eventMap.get(eventId)),
    getMember: vi.fn(() => undefined),
    getEventReadUpTo: vi.fn(() => undefined),
    getLiveTimeline: vi.fn(() => ({
      getState: () => ({
        getStateEvents: () => [],
      }),
    })),
    getUnfilteredTimelineSet: vi.fn(() => makeTimelineSet(roots)),
    on: vi.fn((event: unknown, handler: (...args: any[]) => void) =>
      addListener(listeners, event, handler)
    ),
    removeListener: vi.fn((event: unknown, handler: (...args: any[]) => void) =>
      removeListener(listeners, event, handler)
    ),
    emit: (event: unknown, ...args: unknown[]) => emit(listeners, event, ...args),
  } as unknown as Mocked<Room> & { emit: (event: unknown, ...args: unknown[]) => void };

  return { room, roots, threads };
};

const makeRoomWithThreadReplies = (roomId: string, threadCount: number) => {
  const roots = Array.from({ length: threadCount }, (_, index) =>
    makeEvent({ id: `$root-${index}`, body: `Root ${index}`, roomId })
  );
  const replies = roots.map((root, index) =>
    makeEvent({
      id: `$reply-${index}`,
      body: `Reply ${index}`,
      threadRootId: root.getId(),
      roomId,
    })
  );
  const threads = roots.map((root, index) => makeThread(root, [replies[index]!]));
  const threadMap = new Map<string, Thread>(
    roots.map((root, index): [string, Thread] => [root.getId() ?? '', threads[index]!])
  );
  const eventMap = new Map<string, MatrixEvent>([
    ...roots.map((root): [string, MatrixEvent] => [root.getId() ?? '', root]),
    ...replies.map((reply): [string, MatrixEvent] => [reply.getId() ?? '', reply]),
  ]);
  const listeners: ListenerMap = new Map();
  const room = {
    roomId,
    name: 'Room',
    currentState: { getStateEvents: () => [] },
    getMyMembership: vi.fn(() => 'join'),
    isSpaceRoom: vi.fn(() => false),
    getLastActiveTimestamp: vi.fn(() => 100),
    getThreads: vi.fn(() => threads),
    getThread: vi.fn((threadRootId: string) => threadMap.get(threadRootId) ?? null),
    findEventById: vi.fn((eventId: string) => eventMap.get(eventId)),
    getMember: vi.fn(() => undefined),
    getEventReadUpTo: vi.fn(() => undefined),
    getLiveTimeline: vi.fn(() => ({
      getState: () => ({
        getStateEvents: () => [],
      }),
    })),
    getUnfilteredTimelineSet: vi.fn(() => makeTimelineSet([...roots, ...replies])),
    on: vi.fn((event: unknown, handler: (...args: any[]) => void) =>
      addListener(listeners, event, handler)
    ),
    removeListener: vi.fn((event: unknown, handler: (...args: any[]) => void) =>
      removeListener(listeners, event, handler)
    ),
    emit: (event: unknown, ...args: unknown[]) => emit(listeners, event, ...args),
  } as unknown as Mocked<Room> & { emit: (event: unknown, ...args: unknown[]) => void };

  return { room, roots, replies, threads };
};

const makeClient = (rooms: Room | Room[]) => {
  const roomList = Array.isArray(rooms) ? rooms : [rooms];
  const roomMap = new Map(roomList.map((room): [string, Room] => [room.roomId, room]));
  const listeners: ListenerMap = new Map();
  return {
    getUserId: vi.fn(() => '@me:example.org'),
    getRoom: vi.fn((roomId: string) => roomMap.get(roomId) ?? null),
    on: vi.fn((event: unknown, handler: (...args: any[]) => void) =>
      addListener(listeners, event, handler)
    ),
    removeListener: vi.fn((event: unknown, handler: (...args: any[]) => void) =>
      removeListener(listeners, event, handler)
    ),
    emit: (event: unknown, ...args: unknown[]) => emit(listeners, event, ...args),
  };
};

function HookProbe() {
  useCrossRoomThreadIndex();
  return null;
}

const flushScheduledWork = async () => {
  await act(async () => {
    vi.runOnlyPendingTimers();
    await Promise.resolve();
    await Promise.resolve();
  });
};

const sdkMessage = (roomId: string, id: string, ts: number, extraContent = {}) =>
  new StateMatrixEvent({
    event_id: id,
    room_id: roomId,
    sender: '@bob:example.org',
    origin_server_ts: ts,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: id, ...extraContent },
  });

const mountIndex = async (mx: MatrixClient | ReturnType<typeof makeClient>, roomId: string) => {
  matrixClientMock.mockReturnValue(mx);
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });
  await act(async () => {
    const view = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    onTestFinished(async () => {
      await act(() => view.unmount());
    });
  });
  await flushScheduledWork();
  return (id: string) =>
    store.get(crossRoomThreadIndexAtom).entries.get(getCrossRoomThreadIndexKey(roomId, id));
};

const makeSdkReceiptRoom = () => {
  const userId = '@me:example.org';
  const roomId = '!room:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const previousSupport = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  onTestFinished(() => {
    Thread.hasServerSideSupport = previousSupport;
    clearThreadReceiptTargets(userId);
    clearSeenThreadRoots(userId);
  });
  onTestFinished(keepUnthreadedReceiptEvents(mx));
  const room = new SdkRoom(roomId, mx, userId, { timelineSupport: true });
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  const requests = vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({});
  const expectReceiptPost = (eventId: string, threadId: string) =>
    expect(requests).toHaveBeenCalledExactlyOnceWith(
      'POST',
      expect.stringContaining(`/receipt/m.read/${encodeURIComponent(eventId)}`),
      undefined,
      { thread_id: threadId }
    );
  return { mx, room, userId, roomId, requests, expectReceiptPost };
};

const startRedactionIndex = async () => {
  const userId = '@bob:example.org';
  const roomId = '!deletions:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new SdkRoom(roomId, mx, userId, {
    timelineSupport: true,
    pendingEventOrdering: PendingEventOrdering.Detached,
  });
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room.currentState, [RoomStateEvent.Events]);
  const entry = await mountIndex(mx, roomId);
  const mapEvent = mx.getEventMapper();
  const add = async (...events: MatrixEvent[]) => {
    await act(async () =>
      room.addLiveEvents(
        events.map((event) => mapEvent(event.event)),
        { addToState: false }
      )
    );
    await flushScheduledWork();
  };
  const redaction = (target: string, id = `$delete-${target}`) =>
    new StateMatrixEvent({
      event_id: id,
      room_id: roomId,
      sender: userId,
      type: 'm.room.redaction',
      redacts: target,
      content: { redacts: target },
    });
  const tag = async () => {
    const event = new StateMatrixEvent({
      event_id: '$planning-tag',
      room_id: roomId,
      sender: userId,
      type: MINDROOM_THREAD_TAGS_EVENT,
      state_key: buildPerTagStateKey('$root', 'planning'),
      content: { set_by: userId, set_at: '2026-11-20T00:00:00Z' },
    });
    act(() => room.currentState.setStateEvents([event]));
    await flushScheduledWork();
  };
  const pendingDelete = async (target: string) => {
    const pending = redaction(target, `~delete-${target}`);
    pending.setStatus(EventStatus.SENDING);
    act(() => room.addPendingEvent(pending, target));
    await flushScheduledWork();
    return async () => {
      act(() => {
        room.updatePendingEvent(pending, EventStatus.NOT_SENT);
        room.updatePendingEvent(pending, EventStatus.CANCELLED);
      });
      await flushScheduledWork();
    };
  };
  const edit = (id: string, target: string, body: string, ts = 300) =>
    sdkMessage(roomId, id, ts, {
      body: `* ${body}`,
      'm.new_content': { msgtype: 'm.text', body },
      'm.relates_to': { rel_type: RelationType.Replace, event_id: target },
    });
  const root = sdkMessage(roomId, '$root', 100, { body: 'Check the seed tray' });
  return { add, edit, entry, pendingDelete, redaction, room, roomId, root, tag };
};

describe('useCrossRoomThreadIndex', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    clearThreadSummarySharedState();
    activeSessionMock.mockReturnValue({
      sessionId: 'session',
      userId: '@me:example.org',
      baseUrl: 'https://example.org',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });
  });

  afterEach(() => {
    resetPendingThreadTagsForTests();
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    localStorage.clear();
    clearThreadSummarySharedState();
  });

  it('joins both types at bootstrap and invalidates only affected roots on slot reuse', async () => {
    const { room } = makeRoomWithThreads(slot.room_id, [
      { id: '$scheduled', body: 'Scheduled A' },
      { id: '$other', body: 'Scheduled B' },
      { id: '$legacy', body: 'Legacy' },
    ]);
    const workflow = JSON.parse(slot.content.workflow) as Record<string, unknown>;
    const schedule = (
      threadId: string,
      taskId = slot.content.task_id,
      status = 'pending',
      sender = slot.sender
    ) =>
      new StateMatrixEvent({
        ...slot,
        event_id: `$${taskId}-${status}`,
        sender,
        content: {
          ...slot.content,
          status,
          task_id: taskId,
          workflow: JSON.stringify({
            ...workflow,
            thread_id: threadId,
            schedule_type: 'cron',
            execute_at: null,
            cron_schedule: { minute: '0', hour: '9', day: '*', month: '*', weekday: '*' },
          }),
          cron_description: 'At 09:00 (UTC)',
        },
      });
    const legacy = new StateMatrixEvent({
      type: MINDROOM_SCHEDULED_TASK_EVENT,
      state_key: 'legacy',
      sender: slot.sender,
      content: { status: 'pending', thread_id: '$legacy' },
    });
    let events = [schedule('$scheduled')];
    Object.defineProperty(room, 'myUserId', { value: '@me:example.org' });
    const getStateEvents = vi.fn((type: string) =>
      type === slot.type ? events : type === MINDROOM_SCHEDULED_TASK_EVENT ? [legacy] : []
    );
    Object.defineProperty(room, 'currentState', { value: { getStateEvents } });
    const client = makeClient(room);
    matrixClientMock.mockReturnValue(client);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    const entry = (id: string) =>
      store.get(crossRoomThreadIndexAtom).entries.get(getCrossRoomThreadIndexKey(room.roomId, id))!;
    expect(entry('$scheduled').threadRecord.status.scheduledTaskCount).toBe(1);
    expect(entry('$legacy').threadRecord.status.scheduledTaskCount).toBe(1);
    expect(getStateEvents.mock.calls.filter(([type]) => type === slot.type)).toHaveLength(1);
    const other = entry('$other');
    const publish = async (event: StateMatrixEvent) => {
      events = [event];
      await act(async () => {
        client.emit(RoomStateEvent.Events, event, { roomId: room.roomId });
      });
      await flushScheduledWork();
    };
    room.getThread.mockClear();
    await publish(schedule('$scheduled', slot.content.task_id, 'completed'));
    expect(entry('$scheduled').threadRecord.status.scheduledTaskCount).toBe(0);
    expect(entry('$other')).toBe(other);
    expect(room.getThread.mock.calls.every(([id]) => id === '$scheduled')).toBe(true);
    await publish(schedule('$scheduled', 's1_abc_defghijklmno_0123456789ABCDEF'));
    expect(entry('$scheduled').threadRecord.status.scheduledTaskCount).toBe(1);
    // A sync gap skips settlement: the same key moves directly between pending generations.
    const successorId = 's1_abc_defghijklmno_FEDCBA9876543210';
    await publish(schedule('$other', successorId));
    expect(entry('$scheduled').threadRecord.status.scheduledTaskCount).toBe(0);
    expect(entry('$other').threadRecord.status.scheduledTaskCount).toBe(1);
    await publish(schedule('$other', successorId, 'pending', '@mallory:example.org'));
    expect(entry('$other').threadRecord.status.scheduledTaskCount).toBe(0);
    room.getThread.mockClear();
    await publish(events[0]!);
    expect(room.getThread).not.toHaveBeenCalled();
    await act(async () => {
      renderer.unmount();
    });
  });

  it('expires every timed schedule without state events, even alongside recurring work', async () => {
    const { room } = makeRoomWithThreads('!room:example.org', [
      { id: '$mixed', body: 'Mixed', sender: '@me:example.org' },
      { id: '$timed', body: 'Timed only', sender: '@me:example.org' },
    ]);
    const start = Date.now();
    const scheduled = (
      id: string,
      threadId: string,
      offset?: number,
      sender = '@mindroom_agent:example.org'
    ) =>
      new StateMatrixEvent({
        type: 'com.mindroom.scheduled.task',
        state_key: id,
        sender,
        content: {
          status: 'pending',
          thread_id: threadId,
          ...(offset === undefined
            ? { cron_description: 'Every day' }
            : { execute_at: new Date(start + offset).toISOString() }),
        },
      });
    const events = [
      scheduled('cron', '$mixed'),
      scheduled('first', '$mixed', 1_000),
      scheduled('timed', '$timed', 2_000),
      scheduled('last', '$mixed', 3_000),
      scheduled('untrusted', '$timed', 4_000, '@member:example.org'),
    ];
    Object.defineProperty(room, 'myUserId', { value: '@me:example.org' });
    Object.defineProperty(room, 'currentState', {
      value: {
        getStateEvents: (type: string) => (type === 'com.mindroom.scheduled.task' ? events : []),
      },
    });
    matrixClientMock.mockReturnValue(makeClient(room));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    const byRoot = (id: string) =>
      store.get(crossRoomThreadIndexAtom).entries.get(getCrossRoomThreadIndexKey(room.roomId, id))!
        .threadRecord;
    const advance = (ms: number) =>
      act(async () => {
        vi.advanceTimersByTime(ms);
      });
    await advance(500);
    expect(byRoot('$mixed').status.scheduledTaskCount).toBe(3);
    expect(byRoot('$mixed').status.nextScheduledTs).toBeUndefined();
    expect(threadBoardColumn(byRoot('$timed'), Date.now())).toBe('later');

    await advance(1_000);
    expect(byRoot('$mixed').status.scheduledTaskCount).toBe(2);
    expect(threadBoardColumn(byRoot('$timed'), Date.now())).toBe('later');
    await advance(1_000);
    expect(threadBoardColumn(byRoot('$timed'), Date.now())).toBe('open');
    await advance(1_000);
    expect(byRoot('$mixed').status).toMatchObject({
      scheduledTaskCount: 1,
      cronDescription: 'Every day',
    });
    expect(threadBoardColumn(byRoot('$mixed'), Date.now())).toBe('later');
    await act(async () => renderer.unmount());
  });

  it('refreshes only changed background-job threads and ignores repeated membership state', async () => {
    const { room, roots } = makeRoomWithThreads('!room:example.org', [
      { id: '$job', body: 'Job' },
      { id: '$other', body: 'Other' },
    ]);
    const agent = '@mindroom_agent:example.org';
    let jobs: StateMatrixEvent[] = [];
    Object.defineProperty(room, 'myUserId', { value: '@me:example.org' });
    Object.defineProperty(room, 'currentState', { value: { getStateEvents: () => jobs } });
    room.getMember.mockReturnValue({ membership: 'join' } as never);
    const client = makeClient(room);
    matrixClientMock.mockReturnValue(client);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    const rootId = roots[0]!.getId()!;
    const publish = async (status?: string) => {
      const event = new StateMatrixEvent({
        type: 'io.mindroom.background_jobs',
        state_key: agent,
        sender: agent,
        content: {
          jobs: status
            ? [
                {
                  job_id: 'job',
                  thread_id: rootId,
                  status,
                  kind: 'tool',
                  tool: 'shell',
                  started_at: '2026-11-15T00:00:00Z',
                },
              ]
            : [],
        },
      });
      jobs = [event];
      await act(async () => {
        client.emit(RoomStateEvent.Events, event, { roomId: room.roomId });
      });
      await flushScheduledWork();
    };
    room.getThread.mockClear();
    await publish('running');
    const entry = () =>
      store
        .get(crossRoomThreadIndexAtom)
        .entries.get(getCrossRoomThreadIndexKey(room.roomId, rootId))!;
    expect(entry().threadRecord.status.hasBackgroundJob).toBe(true);
    expect(room.getThread.mock.calls.every(([id]) => id === rootId)).toBe(true);
    await publish('awaiting_approval');
    expect(entry().threadRecord.status.hasBackgroundApproval).toBe(true);
    const membership = async (value: 'join' | 'leave') => {
      const event = new StateMatrixEvent({
        type: 'm.room.member',
        state_key: agent,
        sender: agent,
        content: { membership: value },
      });
      await act(async () => {
        // The SDK emits Events before it updates the member, then Members afterwards.
        client.emit(RoomStateEvent.Events, event, { roomId: room.roomId });
        room.getMember.mockReturnValue({ membership: value } as never);
        client.emit(RoomStateEvent.Members, event, { roomId: room.roomId }, room.getMember(agent));
      });
      await flushScheduledWork();
    };
    room.getThread.mockClear();
    await membership('join');
    expect(room.getThread).not.toHaveBeenCalled();
    await membership('leave');
    expect(entry().threadRecord.status.hasBackgroundJob).toBeFalsy();
    expect(entry().threadRecord.status.hasBackgroundApproval).toBeUndefined();
    expect(room.getThread.mock.calls.every(([id]) => id === rootId)).toBe(true);
    room.getThread.mockClear();
    await membership('leave');
    expect(room.getThread).not.toHaveBeenCalled();
    await membership('join');
    expect(entry().threadRecord.status.hasBackgroundApproval).toBe(true);
    await publish('running');
    expect(entry().threadRecord.status.hasBackgroundJob).toBe(true);
    await membership('leave');
    expect(entry().threadRecord.status.hasBackgroundJob).toBeUndefined();
    await membership('join');
    await publish();
    expect(entry().threadRecord.status.hasBackgroundJob).toBeUndefined();
    await act(async () => {
      renderer.unmount();
    });
  });

  it('reads room tag state once when bootstrapping many threads, including untagged roots', async () => {
    const { room } = makeRoomWithThreadReplies('!room:example.org', 40);
    const tag = new StateMatrixEvent({
      type: MINDROOM_THREAD_TAGS_EVENT,
      sender: '@me:example.org',
      state_key: '["$root-0","resolved"]',
      content: { set_by: '@me:example.org', set_at: '2026-09-21T00:00:00Z' },
    });
    const readTags = vi.fn(() => [tag]);
    vi.mocked(room.getLiveTimeline).mockReturnValue({
      getState: () => ({
        // Like the SDK, each read returns a fresh array.
        getStateEvents: (type: string) => (type === MINDROOM_THREAD_TAGS_EVENT ? readTags() : null),
      }),
    } as never);
    matrixClientMock.mockReturnValue(makeClient(room));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    const entries = store.get(crossRoomThreadIndexAtom).entries;
    expect(entries.size).toBe(40);
    expect(entries.get(getCrossRoomThreadIndexKey(room.roomId, '$root-0'))?.isResolved).toBe(true);
    expect(entries.get(getCrossRoomThreadIndexKey(room.roomId, '$root-39'))?.isResolved).toBe(
      false
    );
    expect(readTags).toHaveBeenCalledOnce();
    renderer.unmount();
  });

  it.each(['ACK', 'rejection', 'expiry'])(
    'does not enqueue a same-ID replacement for a late tag %s',
    async (completion) => {
      const { room: outgoing, root } = makeRoom();
      const { room: incoming } = makeRoom();
      Object.defineProperty(root, 'isThreadRoot', { value: true });
      const { roomId } = outgoing;
      const userId = '@me:example.org';
      const sdk = createClient({ baseUrl: 'https://example.org', userId });
      const sdkRoom = new SdkRoom(roomId, sdk, userId, { timelineSupport: true });
      const replacement = new SdkRoom(roomId, sdk, userId, { timelineSupport: true });
      outgoing.getLiveTimeline.mockImplementation(() => sdkRoom.getLiveTimeline());
      incoming.getLiveTimeline.mockImplementation(() => replacement.getLiveTimeline());
      outgoing.getUnfilteredTimelineSet.mockImplementation(() =>
        sdkRoom.getUnfilteredTimelineSet()
      );
      const put = deferred<{ event_id: string }>();
      const alice = {
        ...makeClient(outgoing),
        getSafeUserId: () => userId,
        sendStateEvent: vi.fn().mockReturnValue(put.promise),
      };
      matrixClientMock.mockReturnValue(alice);
      const store = createStore();
      store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });
      const view = React.createElement(Provider, { store }, React.createElement(HookProbe));
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(view);
      });
      onTestFinished(() => {
        act(() => renderer.unmount());
      });
      const advance = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await advance(200);
      const resolved = () =>
        store.get(crossRoomThreadIndexAtom).entries.get(getCrossRoomThreadIndexKey(roomId, '$root'))
          ?.isResolved;
      let reopening!: Promise<void>;
      act(() => {
        reopening = writeThreadTag(
          alice as unknown as MatrixClient,
          outgoing,
          '$root',
          RESOLVED_TAG,
          false
        );
      });
      await advance(200);

      await act(async () => {
        if (completion === 'expiry') {
          // Refreshing the joined room list can replace its SDK object without changing the ID.
          alice.getRoom.mockReturnValue(incoming);
          store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomId] });
        } else {
          matrixClientMock.mockReturnValue(makeClient(incoming));
          activeSessionMock.mockReturnValue({ sessionId: 'other-session', userId });
          renderer.update(React.createElement(Provider, { store }, React.createElement(HookProbe)));
        }
      });
      await advance(200);
      expect(outgoing.removeListener).toHaveBeenCalledWith(
        RoomEvent.Timeline,
        expect.any(Function)
      );
      expect(incoming.on).toHaveBeenCalledWith(RoomEvent.Timeline, expect.any(Function));
      expect(resolved()).toBe(false);
      incoming.getThread.mockClear();
      if (completion === 'rejection') {
        put.reject(new Error('old PUT failed'));
        await expect(reopening).rejects.toThrow('old PUT failed');
      } else {
        if (completion === 'ACK') {
          sdkRoom.currentState.setStateEvents([
            new StateMatrixEvent({
              type: MINDROOM_THREAD_TAGS_EVENT,
              state_key: buildPerTagStateKey('$root', RESOLVED_TAG),
              room_id: roomId,
              event_id: '$old-reopen',
              sender: userId,
              content: {},
            }),
          ]);
        }
        put.resolve({ event_id: '$old-reopen' });
        await reopening;
        if (completion === 'expiry') await advance(15_000);
      }
      await advance(200);
      expect(hasPendingThreadTags(outgoing, '$root')).toBe(false);
      expect(incoming.getThread).not.toHaveBeenCalled();
      expect(resolved()).toBe(false);

      act(() =>
        setPendingThreadTag(incoming, '$root', RESOLVED_TAG, {
          set_by: userId,
          set_at: '2026-09-21T00:00:00Z',
        })
      );
      await advance(200);
      expect(resolved()).toBe(true);
    }
  );

  const reopenEchoCases = [
    'separate',
    'coalesced',
    'coalesced before ACK',
    'successor',
    'successor before ACK',
  ];
  it.each(reopenEchoCases)('reconciles Reopen with %s state echoes', async (delivery) => {
    const threadRootId = '$root';
    const { room, root } = makeRoom();
    Object.defineProperty(root, 'isThreadRoot', { value: true });
    const userId = '@me:example.org';
    const sdk = createClient({ baseUrl: 'https://example.org', userId });
    const sdkRoom = new SdkRoom(room.roomId, sdk, userId, { timelineSupport: true });
    vi.mocked(room.getLiveTimeline).mockImplementation(() => sdkRoom.getLiveTimeline());
    vi.mocked(room.getUnfilteredTimelineSet).mockImplementation(() =>
      sdkRoom.getUnfilteredTimelineSet()
    );
    const roomState = sdkRoom.currentState;
    const reopenAck = deferred<{ event_id: string }>();
    const mx = {
      ...makeClient(room),
      getSafeUserId: () => userId,
      sendStateEvent: vi
        .fn()
        .mockResolvedValueOnce({ event_id: '$echo-300' })
        .mockReturnValueOnce(reopenAck.promise),
    };
    Object.defineProperty(room, 'client', { value: mx });
    matrixClientMock.mockReturnValue(mx);
    roomState.on(RoomStateEvent.Events, (event, state, replaced) => {
      mx.emit(RoomStateEvent.Events, event, state, replaced);
      room.emit(RoomStateEvent.Events, event, state, replaced);
    });
    sdkRoom.on(RoomEvent.Timeline, (event, _room, ...args) => {
      room.emit(RoomEvent.Timeline, event, room, ...args);
    });
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let threadResolved: boolean;
    let roomResolved: boolean;
    const readerCommits: boolean[] = [];
    function Readers() {
      const thread = useThreadTags(room, threadRootId).isResolved;
      const overview = useRoomThreadResolutionMap(room).get(threadRootId)?.isResolved ?? false;
      React.useLayoutEffect(() => {
        threadResolved = thread;
        roomResolved = overview;
        readerCommits.push(thread || overview);
      }, [thread, overview]);
      return null;
    }
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(HookProbe),
          React.createElement(
            PowerLevelsContextProvider,
            { value: getPowersLevelFromMatrixEvent() },
            React.createElement(Readers)
          )
        )
      );
    });
    onTestFinished(async () => {
      await act(async () => renderer.unmount());
    });
    await flushScheduledWork();
    const entry = () =>
      store
        .get(crossRoomThreadIndexAtom)
        .entries.get(getCrossRoomThreadIndexKey(room.roomId, threadRootId));
    const expectResolved = (resolved: boolean) => {
      expect({ threadResolved, roomResolved, indexed: entry()?.isResolved }).toEqual({
        threadResolved: resolved,
        roomResolved: resolved,
        indexed: resolved,
      });
    };
    const flushIndex = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
    const metadata = { set_by: '@me:example.org', set_at: '2026-09-21T00:00:00Z' };
    const makeEcho = (
      tagName: string,
      content: Record<string, unknown>,
      ts: number,
      sender = metadata.set_by
    ) =>
      new StateMatrixEvent({
        type: MINDROOM_THREAD_TAGS_EVENT,
        event_id: `$echo-${ts}`,
        room_id: room.roomId,
        sender,
        state_key: buildPerTagStateKey(threadRootId, tagName),
        origin_server_ts: ts,
        content,
      });
    const publish = async (event: StateMatrixEvent) => {
      await act(() => roomState.setStateEvents([event]));
      await flushIndex();
    };
    const write = (present: boolean) =>
      writeThreadTag(mx as unknown as MatrixClient, room, threadRootId, RESOLVED_TAG, present, {
        set_at: metadata.set_at,
      });
    await publish(makeEcho(RESOLVED_TAG, {}, 200));
    expectResolved(false);
    await act(() => write(true));
    await flushIndex();
    expectResolved(true);
    expect(entry()?.resolvedTs).toBeUndefined();

    let reopening!: Promise<void>;
    act(() => {
      reopening = write(false);
    });
    const finishWrite = async () => {
      await act(async () => {
        reopenAck.resolve({ event_id: '$echo-350' });
        await reopening;
      });
      await flushIndex();
    };
    const echoFirst = delivery.endsWith('before ACK');
    if (!echoFirst) await finishWrite();
    await flushIndex();
    expectResolved(false);
    const snooze = { ...metadata, data: { until: '2099-09-22T00:00:00Z' } };
    act(() => {
      setPendingThreadTag(room, threadRootId, SNOOZED_TAG, snooze);
      roomState.setStateEvents([makeEcho(SNOOZED_TAG, snooze, 290)]);
      expect(hasPendingThreadTags(room, threadRootId, SNOOZED_TAG)).toBe(false);
    });
    expect(hasPendingThreadTags(room, threadRootId, RESOLVED_TAG)).toBe(true);

    const removal = makeEcho(RESOLVED_TAG, {}, 350);
    const participant = makeEcho(RESOLVED_TAG, metadata, 400, '@alice:example.org');
    if (delivery === 'separate') {
      readerCommits.length = 0;
      await publish(makeEcho(RESOLVED_TAG, {}, 295)); // An older removal, not the acknowledged ID.
      expect(hasPendingThreadTags(room, threadRootId, RESOLVED_TAG)).toBe(true);
      await publish(makeEcho(RESOLVED_TAG, metadata, 300));
      expectResolved(false);
      await publish(removal);
      expectResolved(false);
      expect(readerCommits).not.toContain(true);
      expect(getPendingThreadTagRootIds(room)).toEqual([]);
      await publish(participant);
    } else if (delivery.startsWith('successor')) {
      await publish(
        new StateMatrixEvent({
          ...participant.event,
          event_id: '$wrong-link',
          unsigned: { replaces_state: '$echo-325' },
        })
      );
      expectResolved(false);
      const successor = new StateMatrixEvent({
        ...participant.event,
        unsigned: { replaces_state: '$echo-350' },
      });
      act(() => mx.emit(RoomStateEvent.Events, successor, roomState));
      expectResolved(false); // A state notification that did not become current is not evidence.
      await act(() => sdkRoom.addLiveEvents([successor], { addToState: false }));
      await flushIndex();
      expectResolved(false); // A timeline-only link is not current state evidence.
      await publish(successor); // Limited sync sends the new state but omits our removal.
    } else {
      // state_after keeps the participant's new Resolve; our removal arrives only in the timeline.
      await publish(participant);
      expectResolved(false);
      await act(() => sdkRoom.addLiveEvents([removal], { addToState: false }));
      await flushIndex();
    }
    if (echoFirst) {
      expectResolved(false);
      await finishWrite();
    }
    expectResolved(true);
    expect(getPendingThreadTagRootIds(room)).toEqual([]);
  });

  it.each(['canonical', 'legacy'])(
    'only rebuilds the changed thread on %s resolve and reopen',
    async (format) => {
      const { room, replies } = makeRoomWithThreadReplies('!room:example.org', 3);
      let tag = new StateMatrixEvent({
        type: MINDROOM_THREAD_TAGS_EVENT,
        sender: '@me:example.org',
        state_key: format === 'canonical' ? '["$root-1","resolved"]' : '$root-1',
        content: {},
      });
      const readTags = vi.fn((type: string) =>
        type === MINDROOM_THREAD_TAGS_EVENT ? [tag] : null
      );
      vi.mocked(room.getLiveTimeline).mockReturnValue({
        getState: () => ({ getStateEvents: readTags }),
      } as never);
      const mx = makeClient(room);
      matrixClientMock.mockReturnValue(mx);
      const store = createStore();
      store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
      let renderer!: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
      });
      await flushScheduledWork();
      const untouched = store
        .get(crossRoomThreadIndexAtom)
        .entries.get(getCrossRoomThreadIndexKey(room.roomId, '$root-0'));
      const untouchedContent = vi.spyOn(replies[0]!, 'getContent');
      const metadata = { set_by: '@me:example.org', set_at: '2026-09-21T00:00:00Z' };
      for (const resolved of [true, false]) {
        tag = new StateMatrixEvent({
          ...tag.event,
          content: resolved
            ? format === 'canonical'
              ? metadata
              : { tags: { resolved: metadata } }
            : {},
        });
        await act(async () => {
          readTags.mockClear();
          mx.emit(RoomStateEvent.Events, tag, { roomId: room.roomId });
          expect(readTags).not.toHaveBeenCalled();
          await Promise.resolve();
        });
        await flushScheduledWork();
        const entries = store.get(crossRoomThreadIndexAtom).entries;
        expect(entries.get(getCrossRoomThreadIndexKey(room.roomId, '$root-1'))?.isResolved).toBe(
          resolved
        );
        expect(entries.get(getCrossRoomThreadIndexKey(room.roomId, '$root-0'))).toBe(untouched);
        expect(untouchedContent).not.toHaveBeenCalled();
      }
      renderer.unmount();
    }
  );

  it.each(['sync', 'local'])(
    'suspends global resolution for %s pins and restores it on unpin',
    async (source) => {
      const { room } = makeRoom();
      const mx = {
        ...makeClient(room),
        getSafeUserId: () => '@me:example.org',
        getStateEvent: vi.fn(async () => ({ pinned: [] as string[] })),
        sendStateEvent: vi.fn(async () => ({ event_id: '$saved' })),
      };
      const tags = new StateMatrixEvent({
        type: MINDROOM_THREAD_TAGS_EVENT,
        sender: '@me:example.org',
        state_key: '["$root","resolved"]',
        content: { set_by: '@me:example.org', set_at: '2026-09-21T00:00:00Z' },
      });
      let pins = new StateMatrixEvent({
        type: 'm.room.pinned_events',
        state_key: '',
        event_id: '$initial',
        content: { pinned: [] },
      });
      const state = {
        roomId: room.roomId,
        getStateEvents: (type: string) => {
          if (type === MINDROOM_THREAD_TAGS_EVENT) return [tags];
          if (type === 'm.room.pinned_events') return pins;
          if (type === 'm.room.power_levels')
            return new StateMatrixEvent({ content: { users: { '@me:example.org': 100 } } });
          return undefined;
        },
      };
      vi.mocked(room.getLiveTimeline).mockReturnValue({ getState: () => state } as never);
      matrixClientMock.mockReturnValue(mx);
      const store = createStore();
      store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
      let renderer!: ReturnType<typeof create>;
      await act(async () => {
        renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
      });
      const entries = () => Array.from(store.get(crossRoomThreadIndexAtom).entries.values());
      const liveRows = () => {
        const indexed = entries();
        return partitionLiveThreadWorkflow(
          indexed,
          new Map(),
          undefined,
          new Set(),
          indexed[0]?.lastActivityTs ?? 0,
          () => undefined
        ).scoped;
      };
      const syncPins = async (ids: string[]) => {
        await act(async () => {
          pins = new StateMatrixEvent({
            type: 'm.room.pinned_events',
            state_key: '',
            content: { pinned: ids },
          });
          room.emit(RoomStateEvent.Events, pins, state);
          mx.emit(RoomStateEvent.Events, pins, state);
        });
        await flushScheduledWork();
      };
      try {
        await flushScheduledWork();
        expect(entries()[0]!.isResolved).toBe(true);
        expect(liveRows()).toHaveLength(0);
        if (source === 'sync') await syncPins(['$root']);
        else {
          await act(async () => {
            await setRoomEventPinned(mx as never, room, '$root', true);
          });
          await flushScheduledWork();
        }
        expect(entries()[0]!.isResolved).toBe(false);
        expect(entries()[0]!.threadRecord.status.isResolved).toBe(false);
        expect(entries().filter((entry) => !entry.isResolved)).toHaveLength(1);
        expect(liveRows()).toHaveLength(1);
        await syncPins(['$root']);
        await syncPins([]);
        expect(entries()[0]!.isResolved).toBe(true);
        expect(entries().filter((entry) => !entry.isResolved)).toHaveLength(0);
        expect(liveRows()).toHaveLength(0);
      } finally {
        act(() => renderer.unmount());
      }
    }
  );

  it('bootstraps loaded joined room threads lazily and registers listeners while mounted', async () => {
    const { room } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });

    await flushScheduledWork();

    const snapshot = store.get(crossRoomThreadIndexAtom);
    expect(snapshot.bootstrapped).toBe(true);
    expect(snapshot.entries.size).toBe(1);
    expect(room.on).toHaveBeenCalledWith(RoomEvent.Timeline, expect.any(Function));
    expect(room.on).toHaveBeenCalledWith(RoomEvent.LocalEchoUpdated, expect.any(Function));
    expect(room.on).toHaveBeenCalledWith(ThreadEvent.NewReply, expect.any(Function));
    expect(mx.on).toHaveBeenCalledWith(RoomEvent.MyMembership, expect.any(Function));
    const membersHandler = mx.on.mock.calls.find(
      ([event]) => event === RoomStateEvent.Members
    )?.[1];
    expect(membersHandler).toBeTypeOf('function');
    expect(mx.on).toHaveBeenCalledWith(MatrixEventEvent.Decrypted, expect.any(Function));

    await act(async () => {
      renderer?.unmount();
    });
    expect(room.removeListener).toHaveBeenCalledWith(RoomEvent.Timeline, expect.any(Function));
    expect(room.removeListener).toHaveBeenCalledWith(
      RoomEvent.LocalEchoUpdated,
      expect.any(Function)
    );
    expect(mx.removeListener).toHaveBeenCalledWith(RoomStateEvent.Events, expect.any(Function));
    expect(mx.removeListener).toHaveBeenCalledWith(RoomStateEvent.Members, membersHandler);
  });

  it('skips a listed thread whose root is itself a reply in another thread', async () => {
    // Old nested threads that the server still lists; the room view skips them too.
    const { room } = makeRoom('!room:example.org', {
      rootContent: {
        msgtype: 'm.text',
        body: 'Thinking...',
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$outer-root' },
      },
    });
    matrixClientMock.mockReturnValue(makeClient(room));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const snapshot = store.get(crossRoomThreadIndexAtom);
    expect(snapshot.bootstrapped).toBe(true);
    expect(snapshot.entries.size).toBe(0);
  });

  it('keeps bootstrapped false for dirty thread flushes before lazy bootstrap drains', async () => {
    const { room, thread } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });

    await act(async () => {
      room.emit(ThreadEvent.Update, thread);
      await Promise.resolve();
    });

    const dirtySnapshot = store.get(crossRoomThreadIndexAtom);
    expect(dirtySnapshot.entries.size).toBe(1);
    expect(dirtySnapshot.bootstrapped).toBe(false);

    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).bootstrapped).toBe(true);
  });

  it('rebuilds a thread once for a burst of updates inside the flush interval', async () => {
    // The flush interval runs on performance.now, which Vitest fakes only on request.
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
        'setImmediate',
        'clearImmediate',
        'Date',
        'performance',
      ],
    });
    const { room, threads, replies } = makeRoomWithThreadReplies('!room:example.org', 2);
    matrixClientMock.mockReturnValue(makeClient(room));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    const replyContent = vi.spyOn(replies[0]!, 'getContent');
    const emitUpdates = async (count: number) => {
      for (let index = 0; index < count; index += 1) {
        // Each SDK update arrives in its own task, so each microtask checkpoint passes.
        await act(async () => {
          room.emit(ThreadEvent.Update, threads[0]);
          await Promise.resolve();
        });
      }
      await flushScheduledWork();
    };

    await emitUpdates(1);
    const readsPerRebuild = replyContent.mock.calls.length;
    replyContent.mockClear();
    await emitUpdates(5);

    expect(readsPerRebuild).toBeGreaterThan(0);
    expect(replyContent).toHaveBeenCalledTimes(readsPerRebuild);
    renderer.unmount();
  });

  it('does not re-add a deleted thread from an update queued before the delete', async () => {
    const { room, threads } = makeRoomWithThreadReplies('!room:example.org', 2);
    matrixClientMock.mockReturnValue(makeClient(room));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    const deletedKey = getCrossRoomThreadIndexKey(room.roomId, '$root-0');
    expect(store.get(crossRoomThreadIndexAtom).entries.has(deletedKey)).toBe(true);

    await act(async () => {
      room.emit(ThreadEvent.Update, threads[0]);
      room.emit(ThreadEvent.Delete, threads[0]);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.has(deletedKey)).toBe(false);
    renderer.unmount();
  });

  it('bootstraps every SDK thread without waiting for the cached summaries', async () => {
    // Bootstrap scans rooms in chunks of 5 across idle callbacks.
    let finishRead!: () => void;
    const readSummaries = vi
      .spyOn(cacheDb, 'loadCachedThreadSummaries')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRead = () =>
              resolve(
                new Map([
                  ['$root-0', { summaryText: 'Cached title', generatedTs: 200, messageCount: 1 }],
                ])
              );
          })
      )
      .mockImplementation(() => new Promise(() => {}));
    const rooms = Array.from(
      { length: 7 },
      (_, index) => makeRoomWithThreadReplies(`!room-${index}:example.org`, 1).room
    );
    matrixClientMock.mockReturnValue(makeClient(rooms));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: rooms.map((room) => room.roomId) });
    let atBootstrap: { entries: number; summaryReads: number } | undefined;
    const unsubscribe = store.sub(crossRoomThreadIndexAtom, () => {
      const snapshot = store.get(crossRoomThreadIndexAtom);
      if (snapshot.bootstrapped && !atBootstrap) {
        atBootstrap = {
          entries: snapshot.entries.size,
          summaryReads: readSummaries.mock.calls.length,
        };
      }
    });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    for (let pass = 0; pass < 4; pass += 1) await flushScheduledWork();

    expect(atBootstrap).toEqual({ entries: 7, summaryReads: 0 });
    expect(readSummaries).toHaveBeenCalledWith('session', rooms[0]!.roomId);
    const key = getCrossRoomThreadIndexKey(rooms[0]!.roomId, '$root-0');
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.summaryText).not.toBe(
      'Cached title'
    );

    await act(async () => finishRead());
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.summaryText).toBe('Cached title');
    unsubscribe();
    act(() => renderer.unmount());
  });

  it('does not re-read summaries hydrated before mounting the index', async () => {
    const { room } = makeRoomWithThreadReplies('!already-loaded:example.org', 1);
    const readSummaries = vi
      .spyOn(cacheDb, 'loadCachedThreadSummaries')
      .mockResolvedValue(new Map([['$root-0', { summaryText: 'Previously hydrated' }]]));
    await ensureThreadSummaryStateLoaded('session', room.roomId);
    matrixClientMock.mockReturnValue(makeClient([room]));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    for (let pass = 0; pass < 4; pass += 1) await flushScheduledWork();
    expect(readSummaries).toHaveBeenCalledOnce();
    const key = getCrossRoomThreadIndexKey(room.roomId, '$root-0');
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.summaryText).toBe(
      'Previously hydrated'
    );
    act(() => renderer.unmount());
  });

  it('learns cached root authorship after bootstrap without installing the root', async () => {
    const { room, threads, replies } = makeRoomWithThreadReplies('!room:example.org', 2);
    const ids = ['$root-0', '$root-1'];
    const adoptCachedRoot = vi.fn();
    threads.forEach((thread, i) =>
      Object.assign(thread, {
        id: ids[i],
        rootEvent: undefined,
        adoptCachedRoot,
        getUnfilteredTimelineSet: () => makeTimelineSet([replies[i]!]),
      })
    );
    room.findEventById.mockImplementation((id) => replies.find((reply) => reply.getId() === id));
    vi.spyOn(cacheDb, 'loadCachedThreadSummaries').mockResolvedValue(new Map());
    await ensureThreadSummaryStateLoaded('session', room.roomId);
    const readRoots = vi.spyOn(eventRepository, 'loadCachedThreadRootsByIds').mockResolvedValue(
      ids.map((event_id, i) => ({
        rootEvent: { event_id, sender: i === 0 ? '@me:example.org' : '@alice:example.org' },
      }))
    );
    matrixClientMock.mockReturnValue(makeClient(room));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    const entry = (id: string) =>
      store.get(crossRoomThreadIndexAtom).entries.get(getCrossRoomThreadIndexKey(room.roomId, id));
    expect(store.get(crossRoomThreadIndexAtom).bootstrapped).toBe(true);
    expect(readRoots).not.toHaveBeenCalled();
    await flushScheduledWork();
    await flushScheduledWork();
    expect(readRoots).toHaveBeenCalledExactlyOnceWith('session', room.roomId, ids);
    expect(entry('$root-0')).toMatchObject({
      cachedOwnRoot: true,
      isForUser: false,
      isInvolved: false,
    });
    expect(entry('$root-1')?.cachedOwnRoot).toBeUndefined();
    expect(adoptCachedRoot).not.toHaveBeenCalled();
    expect(threads[0]?.rootEvent).toBeUndefined();

    Object.assign(threads[0]!, {
      rootEvent: makeEvent({ id: '$root-0', sender: '@me:example.org' }),
    });
    room.emit(ThreadEvent.Update, threads[0]);
    await flushScheduledWork();
    expect(entry('$root-0')?.cachedOwnRoot).toBeUndefined();
    expect(entry('$root-0')?.isForUser).toBe(true);
    act(() => renderer.unmount());
  });

  it('hydrates visible and active joined rooms first, two at a time across idle turns', async () => {
    const { room: idle } = makeRoom('!idle:example.org');
    const { room: active } = makeRoom('!active:example.org');
    const { room: recent } = makeRoom('!recent:example.org');
    const { room: visible } = makeRoom('!visible:example.org');
    const { room: leaving } = makeRoom('!leaving:example.org');
    const { room: space } = makeRoom('!space:example.org');
    const rooms = [idle, active, recent, visible, leaving, space];
    active.getLastActiveTimestamp.mockReturnValue(200);
    leaving.getLastActiveTimestamp.mockReturnValue(300);
    space.isSpaceRoom.mockReturnValue(true);
    const location = vi.spyOn(historyStack, 'currentHistoryLocation').mockReturnValue(undefined);
    let rejectRead!: (reason: Error) => void;
    const readSummaries = vi
      .spyOn(cacheDb, 'loadCachedThreadSummaries')
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRead = reject;
          })
      )
      .mockResolvedValue(new Map());
    const readRoomIds = () => readSummaries.mock.calls.map(([, roomId]) => roomId);
    const mx = makeClient(rooms);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: rooms.map((room) => room.roomId) });
    store.set(makeRecentThreadsAtom('@me:example.org'), {
      type: 'BUMP',
      roomId: recent.roomId,
      threadId: '$root',
      openedAt: 200,
    });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    location.mockReturnValue({ pathname: getHomeRoomPath(visible.roomId), search: '', hash: '' });
    await flushScheduledWork();

    const firstReads = [visible.roomId, recent.roomId];
    expect(readRoomIds()).toEqual(firstReads);
    await act(async () => {
      leaving.getMyMembership.mockReturnValue('leave');
      mx.emit(RoomEvent.MyMembership, leaving);
      rejectRead(new Error('Cache unavailable'));
    });
    expect(readRoomIds()).toEqual(firstReads);
    await flushScheduledWork();
    expect(readRoomIds()).toEqual([...firstReads, active.roomId]);
    await flushScheduledWork();
    expect(readRoomIds()).toEqual([...firstReads, active.roomId, idle.roomId]);
    act(() => renderer.unmount());
  });

  it('cancels queued summary hydration and does not refill after unmount', async () => {
    const rooms = Array.from(
      { length: 3 },
      (_, index) => makeRoom(`!room-${index}:example.org`).room
    );
    const finishReads: Array<() => void> = [];
    const readSummaries = vi.spyOn(cacheDb, 'loadCachedThreadSummaries').mockImplementation(
      () =>
        new Promise((resolve) => {
          finishReads.push(() => resolve(new Map()));
        })
    );
    matrixClientMock.mockReturnValue(makeClient(rooms));
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: rooms.map((room) => room.roomId) });
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    await flushScheduledWork();
    expect(readSummaries).toHaveBeenCalledTimes(2);

    await act(async () => finishReads[0]!());
    expect(vi.getTimerCount()).toBe(1);
    act(() => renderer.unmount());
    await act(async () => finishReads[1]!());
    expect(vi.getTimerCount()).toBe(0);
    await flushScheduledWork();
    expect(readSummaries).toHaveBeenCalledTimes(2);
  });

  it('does not index plain live room messages as cross-room threads', async () => {
    const { room } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    await act(async () => {
      room.emit(RoomEvent.Timeline, makeEvent({ id: '$plain', body: 'Plain room message' }), room);
      await Promise.resolve();
    });

    expect(
      store
        .get(crossRoomThreadIndexAtom)
        .entries.has(getCrossRoomThreadIndexKey(room.roomId, '$plain'))
    ).toBe(false);
  });

  it('refreshes a tracked encrypted thread root when it decrypts', async () => {
    const rootContent = { msgtype: 'm.text', body: '[encrypted]' };
    const { room, root } = makeRoom('!room:example.org', { rootContent });
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const key = getCrossRoomThreadIndexKey(room.roomId, '$root');
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.rootPreviewText).toBe(
      '[encrypted]'
    );

    rootContent.body = 'Decrypted needle root';
    await act(async () => {
      mx.emit(MatrixEventEvent.Decrypted, root);
      await Promise.resolve();
    });
    await flushScheduledWork();

    const entry = store.get(crossRoomThreadIndexAtom).entries.get(key);
    expect(entry?.rootPreviewText).toBe('Decrypted needle root');
    expect(entry?.summaryText).toBe('Decrypted needle root');
    expect(entrySearchText(entry!)).toContain('decrypted needle');
  });

  it('refreshes a tracked entry when one of its visible replies decrypts', async () => {
    const replyContent = {
      msgtype: 'm.text',
      body: 'encrypted reply',
      'm.mentions': { user_ids: [] as string[] },
    };
    const reply = makeEvent({
      id: '$reply',
      content: replyContent,
      sender: '@alice:example.org',
      threadRootId: '$root',
      roomId: '!room:example.org',
    });
    const { room } = makeRoom('!room:example.org', { replies: [reply] });
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const key = getCrossRoomThreadIndexKey(room.roomId, '$root');
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.isInvolved).toBe(false);

    replyContent['m.mentions'] = { user_ids: ['@me:example.org'] };
    await act(async () => {
      mx.emit(MatrixEventEvent.Decrypted, reply);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.isInvolved).toBe(true);
  });

  it('uses the reverse event index when decrypted visible replies refresh tracked entries', async () => {
    const { room, replies } = makeRoomWithThreadReplies('!room:example.org', 1000);
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(1000);

    const targetReply = replies[500]!;
    room.getThread.mockClear();

    await act(async () => {
      mx.emit(MatrixEventEvent.Decrypted, targetReply);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(room.getThread.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it('drops a deleted tagged root without an SDK thread', async () => {
    const { add, entry, redaction, room, root, tag } = await startRedactionIndex();
    await add(root);
    await tag();
    expect(room.getThread('$root')).toBeNull();
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

    await add(redaction('$root'));
    expect(entry('$root')).toBeUndefined();
  });

  it('restores the original text when only the edit of a tagged root is deleted', async () => {
    const { add, edit, entry, redaction, room, root, tag } = await startRedactionIndex();
    await add(root);
    await tag();
    await add(edit('$first-edit', '$root', 'Check the seedlings'));
    await add(edit('$edit', '$root', 'Check the greenhouse', 400));
    expect(entry('$root')?.rootPreviewText).toBe('Check the greenhouse');

    await add(redaction('$edit'));
    expect(entry('$root')?.rootPreviewText).toBe('Check the seedlings');
    await add(redaction('$first-edit'));
    expect(room.findEventById('$root')?.getContent().body).toBe('Check the seed tray');
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');
  });

  it('restores a tagged root after a failed local delete, but does not index an untagged message', async () => {
    const { add, entry, pendingDelete, roomId, root, tag } = await startRedactionIndex();
    await add(root, sdkMessage(roomId, '$ordinary', 200));
    await tag();
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

    const cancelRootDelete = await pendingDelete('$root');
    expect(entry('$root')).toBeUndefined();
    await cancelRootDelete();
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

    const cancelOrdinaryDelete = await pendingDelete('$ordinary');
    await cancelOrdinaryDelete();
    expect(entry('$ordinary')).toBeUndefined();
  });

  it('keeps the replies when their root is deleted and drops text when a reply edit is deleted', async () => {
    const { add, edit, entry, redaction, roomId, root } = await startRedactionIndex();
    await add(
      root,
      sdkMessage(roomId, '$reply', 200, {
        body: 'The seeds have sprouted',
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      })
    );
    await add(edit('$edit', '$reply', 'The sprouts need water'));
    expect(entrySearchText(entry('$root')!)).toContain('the sprouts need water');

    await add(redaction('$root'));
    expect(entry('$root')?.rootPreviewText).toBe('');
    expect(entrySearchText(entry('$root')!)).toContain('the sprouts need water');
    await add(redaction('$edit'));
    expect(entrySearchText(entry('$root')!)).not.toContain('the sprouts need water');
    expect(entrySearchText(entry('$root')!)).toContain('the seeds have sprouted');

    await add(redaction('$reply'));
    expect(entry('$root')).toBeUndefined();
  });

  it('keeps a deleted root in an unopened thread with an unloaded reply', async () => {
    const previousSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    onTestFinished(() => {
      Thread.hasServerSideSupport = previousSupport;
    });
    const { add, entry, redaction, room, roomId, root } = await startRedactionIndex();
    const reply = sdkMessage(roomId, '$reply', 200, {
      'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
    });
    root.setUnsigned({
      'm.relations': { [RelationType.Thread]: { count: 1, latest_event: reply.event } },
    });
    await add(root);
    const thread = room.getThread('$root');
    expect(thread?.length).toBe(1);
    expect(thread?.initialEventsFetched).toBe(false);
    expect(thread?.events.map((event) => event.getId())).toEqual(['$root']);
    expect(entry('$root')?.rootPreviewText).toBe('Check the seed tray');

    await add(redaction('$root'));
    expect(entry('$root')?.rootPreviewText).toBe('');
    expect(entry('$root')?.threadRecord.status.replyCount).toBe(1);
  });

  it('refreshes an edited thread root from a filtered timeline replace event', async () => {
    const rootContent = { msgtype: 'm.text', body: 'Original root' };
    let latestEdit: MatrixEvent | undefined;
    const { room } = makeRoom('!room:example.org', {
      rootContent,
      rootReplacingEvent: () => latestEdit,
    });
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const key = getCrossRoomThreadIndexKey(room.roomId, '$root');
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.rootPreviewText).toBe(
      'Original root'
    );

    latestEdit = makeEvent({
      id: '$edit',
      content: {
        msgtype: 'm.text',
        body: '* Original root',
        'm.new_content': { msgtype: 'm.text', body: 'Edited root needle' },
      },
      relation: { rel_type: RelationType.Replace, event_id: '$root' },
      roomId: room.roomId,
    });
    await act(async () => {
      room.emit(RoomEvent.Timeline, latestEdit, room);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.rootPreviewText).toBe(
      'Edited root needle'
    );
  });

  it('refreshes an edited thread root from a decrypted encrypted replace event', async () => {
    let latestEdit: MatrixEvent | undefined;
    const { room } = makeRoom('!room:example.org', {
      rootBody: 'Original encrypted-edit root',
      rootReplacingEvent: () => latestEdit,
    });
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const key = getCrossRoomThreadIndexKey(room.roomId, '$root');
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.rootPreviewText).toBe(
      'Original encrypted-edit root'
    );

    latestEdit = makeEvent({
      id: '$encrypted-edit',
      eventType: 'm.room.encrypted',
      content: {
        msgtype: 'm.text',
        body: '* Original encrypted-edit root',
        'm.new_content': { msgtype: 'm.text', body: 'edited encrypted needle' },
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$root' },
      },
      roomId: room.roomId,
    });
    await act(async () => {
      mx.emit(MatrixEventEvent.Decrypted, latestEdit);
      await Promise.resolve();
    });
    await flushScheduledWork();

    const entry = store.get(crossRoomThreadIndexAtom).entries.get(key);
    expect(entry?.rootPreviewText).toBe('edited encrypted needle');
    expect(entrySearchText(entry!)).toContain('edited encrypted needle');
  });

  it('refreshes a visible reply when its encrypted replace event decrypts', async () => {
    const replyContent: Record<string, unknown> = {
      msgtype: 'm.notice',
      body: 'Original reply summary',
      'io.mindroom.thread_summary': true,
      'm.mentions': { user_ids: [] },
    };
    const reply = makeEvent({
      id: '$reply',
      content: replyContent,
      sender: '@alice:example.org',
      threadRootId: '$root',
      roomId: '!room:example.org',
    });
    const { room } = makeRoom('!room:example.org', { replies: [reply] });
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const key = getCrossRoomThreadIndexKey(room.roomId, '$root');
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.isInvolved).toBe(false);
    expect(entrySearchText(store.get(crossRoomThreadIndexAtom).entries.get(key)!)).toContain(
      'original reply summary'
    );

    const editedReplyContent = {
      msgtype: 'm.notice',
      body: 'Edited encrypted reply needle',
      'io.mindroom.thread_summary': true,
      'm.mentions': { user_ids: ['@me:example.org'] },
    };
    const encryptedReplyEdit = makeEvent({
      id: '$encrypted-reply-edit',
      eventType: 'm.room.encrypted',
      content: {
        msgtype: 'm.notice',
        body: '* Original reply summary',
        'm.new_content': editedReplyContent,
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$reply' },
      },
      roomId: room.roomId,
    });
    Object.assign(replyContent, editedReplyContent);

    await act(async () => {
      mx.emit(MatrixEventEvent.Decrypted, encryptedReplyEdit);
      await Promise.resolve();
    });
    await flushScheduledWork();

    const entry = store.get(crossRoomThreadIndexAtom).entries.get(key);
    expect(entry?.isInvolved).toBe(true);
    expect(entrySearchText(entry!)).toContain('edited encrypted reply needle');
  });

  it('refreshes involvement when a visible reply edit adds and removes a direct mention', async () => {
    let latestEdit: MatrixEvent | undefined;
    const reply = makeEvent({
      id: '$reply',
      content: {
        msgtype: 'm.text',
        body: 'Original reply',
        'm.mentions': { user_ids: [] },
      },
      sender: '@alice:example.org',
      threadRootId: '$root',
      roomId: '!room:example.org',
      replacingEvent: () => latestEdit,
    });
    const { room } = makeRoom('!room:example.org', { replies: [reply] });
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const key = getCrossRoomThreadIndexKey(room.roomId, '$root');
    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.isInvolved).toBe(false);

    latestEdit = makeEvent({
      id: '$edit-add-mention',
      content: {
        msgtype: 'm.text',
        body: '* Original reply',
        'm.mentions': { user_ids: [] },
        'm.new_content': {
          msgtype: 'm.text',
          body: 'Edited reply @me',
          'm.mentions': { user_ids: ['@me:example.org'] },
        },
      },
      relation: { rel_type: RelationType.Replace, event_id: '$reply' },
      roomId: room.roomId,
    });
    await act(async () => {
      room.emit(RoomEvent.Timeline, latestEdit, room);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.isInvolved).toBe(true);

    latestEdit = makeEvent({
      id: '$edit-remove-mention',
      content: {
        msgtype: 'm.text',
        body: '* Edited reply @me',
        'm.new_content': {
          msgtype: 'm.text',
          body: 'Edited reply without mention',
        },
      },
      relation: { rel_type: RelationType.Replace, event_id: '$reply' },
      roomId: room.roomId,
    });
    await act(async () => {
      room.emit(RoomEvent.Timeline, latestEdit, room);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.get(key)?.isInvolved).toBe(false);
  });

  it('refreshes indexed entries when thread summary state changes after bootstrap', async () => {
    const { room } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const key = getCrossRoomThreadIndexKey(room.roomId, '$root');
    expect(entrySearchText(store.get(crossRoomThreadIndexAtom).entries.get(key)!)).not.toContain(
      'cached-only needle'
    );

    await act(async () => {
      storeThreadSummaryInState('session', room.roomId, '$root', {
        summaryText: 'Cached-only needle summary',
        generatedTs: 200,
        messageCount: 2,
      });
      await Promise.resolve();
    });
    await flushScheduledWork();

    const entry = store.get(crossRoomThreadIndexAtom).entries.get(key);
    expect(entry?.summaryText).toBe('Cached-only needle summary');
    expect(entrySearchText(entry!)).toContain('cached-only needle');
  });

  it('publishes one snapshot for one coalesced bootstrap flush instead of one per thread', async () => {
    const { room } = makeRoomWithThreads(
      '!room:example.org',
      Array.from({ length: 20 }, (_, index) => ({ id: `$root-${index}`, body: `Root ${index}` }))
    );
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const snapshot = store.get(crossRoomThreadIndexAtom);
    expect(snapshot.entries.size).toBe(20);
    expect(snapshot.version).toBe(1);
  });

  it('does not publish a new snapshot when a rebuilt thread is semantically unchanged', async () => {
    const { room, thread } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const before = store.get(crossRoomThreadIndexAtom);
    await act(async () => {
      room.emit(ThreadEvent.Update, thread);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom)).toBe(before);
  });

  it('ignores receipts that carry no receipt for the current user', async () => {
    const { room } = makeRoomWithThreadReplies('!room:example.org', 5);
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const before = store.get(crossRoomThreadIndexAtom);
    room.getThread.mockClear();

    await act(async () => {
      room.emit(
        RoomEvent.Receipt,
        makeEvent({
          id: '$receipt-other',
          eventType: 'm.receipt',
          content: {
            '$reply-1': { 'm.read': { '@alice:example.org': { ts: 200, thread_id: '$root-1' } } },
          },
          roomId: room.roomId,
        }),
        room
      );
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(room.getThread).not.toHaveBeenCalled();
    expect(store.get(crossRoomThreadIndexAtom)).toBe(before);
  });

  it('refreshes only the receipted thread for an own threaded receipt', async () => {
    const { room } = makeRoomWithThreadReplies('!room:example.org', 5);
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    room.getThread.mockClear();

    await act(async () => {
      room.emit(
        RoomEvent.Receipt,
        makeEvent({
          id: '$receipt-own',
          eventType: 'm.receipt',
          content: {
            '$reply-3': { 'm.read': { '@me:example.org': { ts: 200, thread_id: '$root-3' } } },
          },
          roomId: room.roomId,
        }),
        room
      );
      await Promise.resolve();
    });
    await flushScheduledWork();

    const queriedThreadIds = new Set(room.getThread.mock.calls.map(([threadId]) => threadId));
    expect(queriedThreadIds).toEqual(new Set(['$root-3']));
  });

  it('refreshes all room threads for own unthreaded receipts', async () => {
    const { room } = makeRoomWithThreadReplies('!room:example.org', 3);
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const allRootIds = new Set(['$root-0', '$root-1', '$root-2']);

    room.getThread.mockClear();
    await act(async () => {
      room.emit(
        RoomEvent.Receipt,
        makeEvent({
          id: '$receipt-unthreaded',
          eventType: 'm.receipt',
          content: { '$reply-1': { 'm.read': { '@me:example.org': { ts: 200 } } } },
          roomId: room.roomId,
        }),
        room
      );
      await Promise.resolve();
    });
    await flushScheduledWork();
    expect(new Set(room.getThread.mock.calls.map(([threadId]) => threadId))).toEqual(allRootIds);
  });

  it('keeps the root stripe after a failed main receipt and clears it on a same-room retry', async () => {
    const { mx, room, userId, roomId, requests, expectReceiptPost } = makeSdkReceiptRoom();
    const root = sdkMessage(roomId, '$root', 100);
    const reply = sdkMessage(roomId, '$reply', 200, {
      'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      'io.mindroom.stream_status': 'streaming',
    });
    const finish = sdkMessage(roomId, '$finish', 300, {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$reply' },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Done',
        'io.mindroom.stream_status': 'completed',
      },
    });
    finish.setThreadId('$root');
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    root.setUnsigned({
      'm.relations': { [RelationType.Thread]: { count: 1, latest_event: reply.event } },
    });
    reply.setUnsigned({ 'm.relations': { [RelationType.Replace]: finish.event } });
    const thread = room.createThread('$root', root, [], false);
    await vi.waitFor(() => expect(thread.replyToEvent?.getId()).toBe('$reply'));
    room.addReceipt(
      new StateMatrixEvent({
        type: 'm.receipt',
        room_id: roomId,
        content: { $reply: { [ReceiptType.Read]: { [userId]: { ts: 200, thread_id: '$root' } } } },
      })
    );
    const entry = await mountIndex(mx, roomId);
    const entryUnread = () => entry('$root')?.isUnread;
    expect(entryUnread()).toBe(true);

    expect(getThreadUnread(thread, userId)).toBe(true);
    const shown = [reply, finish];
    await act(async () => markThreadFinishAsRead(mx, thread, finish, false, shown));
    await flushScheduledWork();
    expectReceiptPost('$finish', '$root');
    expect(getThreadUnread(thread, userId)).toBe(false);
    expect(entryUnread()).toBe(true);

    const post = deferred<object>();
    requests.mockClear().mockReturnValueOnce(post.promise);
    const failedRead = markThreadAsRead(mx, roomId, '$root', false, undefined, shown);
    await flushScheduledWork();
    await flushScheduledWork();
    expectReceiptPost('$root', 'main');
    expect(entryUnread()).toBe(true);
    await act(async () => {
      post.reject(new Error('Main receipt failed'));
      await failedRead;
    });
    await flushScheduledWork();
    expect(entryUnread()).toBe(true);

    requests.mockClear();
    const retry = markThreadAsRead(mx, roomId, '$root', false, undefined, shown);
    await flushScheduledWork();
    await retry;
    await flushScheduledWork();
    expectReceiptPost('$root', 'main');
    expect(entryUnread()).toBe(false);
  });

  it.each([100, 550])(
    'keeps a thread read after an estimated main boundary retreats (root: %s)',
    async (rootTs) => {
      const { mx, room, userId, roomId, expectReceiptPost } = makeSdkReceiptRoom();
      const root = sdkMessage(roomId, '$root', rootTs);
      const reply = sdkMessage(roomId, '$reply', 600, {
        'm.relates_to': { rel_type: RelationType.Thread, event_id: '$root' },
      });
      const timeline = room.getUnfilteredTimelineSet();
      if (rootTs > 500) {
        timeline.addLiveEvent(sdkMessage(roomId, '$unrelated', 300), { addToState: false });
        rememberSeenThreadRoot(userId, roomId, sdkMessage(roomId, '$seen', 200), -Infinity);
      }
      timeline.addLiveEvent(root, { addToState: false });
      const thread = room.createThread('$root', root, [reply], false);
      await vi.waitFor(() => expect(thread.events.at(-1)?.getId()).toBe('$reply'));
      room.addReceipt(
        new StateMatrixEvent({
          type: 'm.receipt',
          room_id: roomId,
          content: {
            $older: { [ReceiptType.ReadPrivate]: { [userId]: { ts: 500, thread_id: 'main' } } },
          },
        })
      );
      expect(getMainTimelineReadTs(room, userId)).toBe(500);
      const entry = await mountIndex(mx, roomId);
      expect(getThreadUnread(thread, userId)).toBe(true);
      expect(entry('$root')?.isUnread).toBe(true);

      const read = markThreadAsRead(mx, roomId, '$root', false, undefined, [reply]);
      await flushScheduledWork();
      await read;
      await flushScheduledWork();
      expect(entry('$root')?.isUnread).toBe(false);

      // No new activity: only the receipt's old target arrives through pagination.
      const older = sdkMessage(roomId, '$older', 50);
      timeline.addEventsToTimeline([older], true, false, room.getLiveTimeline());
      await flushScheduledWork();
      expect(getThreadUnread(thread, userId)).toBe(false);
      expect(entry('$root')?.isUnread).toBe(false);
      expect(getMainTimelineReadTs(room, userId)).toBe(50);
      expect(isSeenThreadRoot(userId, roomId, '$root')).toBe(true);
      if (rootTs > 500) expect(isSeenThreadRoot(userId, roomId, '$seen')).toBe(true);
      expectReceiptPost('$reply', '$root');
    }
  );

  it.each([
    { source: 'pagination', targetTs: 50, rebuild: false, refreshed: false },
    { source: 'pagination', targetTs: 50, rebuild: true, refreshed: true },
    { source: 'known event', targetTs: 50, rebuild: true, refreshed: true },
    { source: 'pagination', targetTs: 150, rebuild: false, refreshed: true },
    { source: 'new receipt', targetTs: 80, rebuild: true, refreshed: true },
    { source: 'synthetic echo', targetTs: 80, rebuild: true, refreshed: false },
    { source: 'public coverage', targetTs: 80, rebuild: true, refreshed: false },
  ])(
    'refreshes only affected roots ($source, target: $targetTs, rebuild: $rebuild)',
    async ({ source, targetTs, rebuild, refreshed }) => {
      const userId = '@me:example.org';
      const roomId = '!room:example.org';
      const mx = createClient({ baseUrl: 'https://example.org', userId });
      onTestFinished(keepUnthreadedReceiptEvents(mx));
      const room = new SdkRoom(roomId, mx, userId, { timelineSupport: true });
      room.updateMyMembership('join');
      mx.store.storeRoom(room);
      mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
      const root = sdkMessage(roomId, '$root', 100);
      const later = sdkMessage(roomId, '$later', 300);
      const timeline = room.getUnfilteredTimelineSet();
      timeline.addLiveEvent(later, { addToState: false });
      const thread = room.createThread('$root', root, [], false);
      room.createThread('$later', later, [], false);
      const entry = await mountIndex(mx, roomId);
      expect(entry('$root')?.isUnread).toBe(true);
      expect(entry('$later')?.isUnread).toBe(true);
      const laterEntry = entry('$later');
      const getThread = vi.spyOn(room, 'getThread');
      const receiveMain = (
        eventId: string,
        ts: number,
        type = ReceiptType.ReadPrivate,
        synthetic = false
      ) =>
        room.addReceipt(
          new StateMatrixEvent({
            type: 'm.receipt',
            room_id: roomId,
            content: {
              [eventId]: { [type]: { [userId]: { ts, thread_id: 'main' } } },
            },
          }),
          synthetic
        );
      receiveMain('$unloaded', 500);
      await flushScheduledWork();
      expect(entry('$root')?.isUnread).toBe(true);
      expect(entry('$later')).toBe(laterEntry);
      expect(getThread).not.toHaveBeenCalled();

      if (rebuild) {
        // A separate refresh can still use the shared projection's estimated read boundary.
        room.emit(ThreadEvent.Update, thread);
        await flushScheduledWork();
        expect(entry('$root')?.isUnread).toBe(false);
        getThread.mockClear();
      }

      const oldBoundary = getMainTimelineReadTs(room, userId);
      expect(oldBoundary).toBe(500);
      let nextBoundary = targetTs;
      if (source === 'pagination') {
        const target = sdkMessage(roomId, '$unloaded', targetTs);
        timeline.addEventsToTimeline([target], true, false, room.getLiveTimeline());
      } else if (source === 'known event') {
        room.addKnownEvent(sdkMessage(roomId, '$unloaded', targetTs));
      } else {
        if (source === 'public coverage') {
          nextBoundary = 120;
          room.addKnownEvent(sdkMessage(roomId, '$covering', nextBoundary));
          receiveMain('$covering', 550, ReceiptType.Read);
        }
        room.addKnownEvent(sdkMessage(roomId, '$older', targetTs));
        const synthetic = source === 'synthetic echo';
        receiveMain('$older', 600, ReceiptType.ReadPrivate, synthetic);
        expect(room.getReadReceiptForUserId(userId, true, ReceiptType.ReadPrivate)?.eventId).toBe(
          synthetic ? '$unloaded' : '$older'
        );
        if (synthetic) nextBoundary = oldBoundary;
      }
      expect(getMainTimelineReadTs(room, userId)).toBe(nextBoundary);
      await flushScheduledWork();
      expect(entry('$root')?.isUnread).toBe(nextBoundary < 100);
      expect(entry('$later')).toBe(laterEntry);
      expect(new Set(getThread.mock.calls.map(([id]) => id))).toEqual(
        new Set(refreshed ? ['$root'] : [])
      );
    }
  );

  it('clears only the locally seen root without a receipt event', async () => {
    const userId = '@me:example.org';
    const { room, roots } = makeRoomWithThreads('!room:example.org', [
      { id: '$seen', body: 'Read thread' },
      { id: '$other', body: 'Unread thread' },
    ]);
    onTestFinished(() => clearSeenThreadRoots(userId));
    const entry = await mountIndex(makeClient(room), room.roomId);
    expect(entry('$seen')?.isUnread).toBe(true);
    const other = entry('$other');
    expect(other?.isUnread).toBe(true);
    room.getThread.mockClear();

    rememberSeenThreadRoot(userId, room.roomId, roots[0]!, -Infinity);
    await flushScheduledWork();

    expect(entry('$seen')?.isUnread).toBe(false);
    expect(entry('$other')).toBe(other);
    expect(new Set(room.getThread.mock.calls.map(([id]) => id))).toEqual(new Set(['$seen']));
  });

  it('enqueues the affected room when a receipt target is learned in another tab', async () => {
    const userId = '@me:example.org';
    const { room } = makeRoomWithThreadReplies('!room:example.org', 2);
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    vi.spyOn(mx, 'getRoom').mockReturnValue(room);
    onClientClose(mx, keepUnthreadedReceiptEvents(mx));
    onTestFinished(() => {
      markClientClosed(mx);
      clearThreadReceiptTargets(userId);
    });
    mx.emit(
      RoomEvent.Receipt,
      new StateMatrixEvent({
        type: 'm.receipt',
        content: { $offTimeline: { 'm.read': { [userId]: { ts: 9000, thread_id: '$root-0' } } } },
      }),
      room
    );
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    await act(async () => {
      const view = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
      onTestFinished(async () => {
        await act(() => view.unmount());
      });
    });
    await flushScheduledWork();
    room.getThread.mockClear();

    const key = `mindroom.threadReceiptTargets:${encodeURIComponent(userId)}`;
    const newValue = JSON.stringify([[room.roomId, '$root-0', '$offTimeline', 150]]);
    localStorage.setItem(key, newValue);
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }));
    await flushScheduledWork();

    expect(new Set(room.getThread.mock.calls.map(([id]) => id))).toEqual(
      new Set(['$root-0', '$root-1'])
    );
  });

  it('rebuilds only the thread whose summary state changed', async () => {
    const { room } = makeRoomWithThreads(
      '!room:example.org',
      Array.from({ length: 5 }, (_, index) => ({ id: `$root-${index}`, body: `Root ${index}` }))
    );
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    room.getThread.mockClear();

    await act(async () => {
      storeThreadSummaryInState('session', room.roomId, '$root-2', {
        summaryText: 'Narrow summary needle',
        generatedTs: 300,
        messageCount: 3,
      });
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(new Set(room.getThread.mock.calls.map(([threadId]) => threadId))).toEqual(
      new Set(['$root-2'])
    );
    const entry = store
      .get(crossRoomThreadIndexAtom)
      .entries.get(getCrossRoomThreadIndexKey(room.roomId, '$root-2'));
    expect(entry?.summaryText).toBe('Narrow summary needle');
  });

  it('removes deleted threads from the index instead of re-upserting stale rows', async () => {
    const { room, thread } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(1);

    await act(async () => {
      room.emit(ThreadEvent.Delete, thread);
      await Promise.resolve();
    });

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
  });

  it('removes an existing entry when a dirty thread can no longer be rebuilt', async () => {
    const { room, thread } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(1);

    room.getThread.mockReturnValue(null);
    room.findEventById.mockReturnValue(undefined);

    await act(async () => {
      room.emit(ThreadEvent.Update, thread);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
  });

  it('drops queued dirty writes after unmount', async () => {
    const { room, thread } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const before = store.get(crossRoomThreadIndexAtom);
    await act(async () => {
      room.emit(ThreadEvent.Update, thread);
      renderer?.unmount();
      await Promise.resolve();
    });

    expect(store.get(crossRoomThreadIndexAtom)).toBe(before);
  });

  it('drops queued dirty writes when the Matrix client user changes before the microtask flush', async () => {
    const { room, thread } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const before = store.get(crossRoomThreadIndexAtom);
    await act(async () => {
      room.emit(ThreadEvent.Update, thread);
      mx.getUserId.mockReturnValue('@other:example.org');
      await Promise.resolve();
    });

    expect(store.get(crossRoomThreadIndexAtom)).toBe(before);
  });

  it('clears the previous account index before the next account bootstrap runs', async () => {
    const { room: roomA } = makeRoom('!room-a:example.org');
    const mxA = makeClient(roomA);
    matrixClientMock.mockReturnValue(mxA);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomA.roomId] });

    let renderer: ReturnType<typeof create> | undefined;
    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(1);

    await act(async () => {
      renderer?.unmount();
    });

    const { room: roomB } = makeRoom('!room-b:example.org');
    const mxB = makeClient(roomB);
    mxB.getUserId.mockReturnValue('@other:example.org');
    matrixClientMock.mockReturnValue(mxB);
    activeSessionMock.mockReturnValue({
      sessionId: 'session-b',
      userId: '@other:example.org',
      baseUrl: 'https://example.org',
      deviceId: 'DEVICE-B',
      accessToken: 'token-b',
      lastUsedAt: 2,
    });
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [roomB.roomId] });

    await act(async () => {
      renderer = create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
      await Promise.resolve();
    });

    const beforeBootstrap = store.get(crossRoomThreadIndexAtom);
    expect(beforeBootstrap.entries.size).toBe(0);
    expect(beforeBootstrap.bootstrapped).toBe(false);
  });

  it('does not re-register room listeners when recent threads change after bootstrap', async () => {
    const { room } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    room.on.mockClear();
    room.removeListener.mockClear();

    await act(async () => {
      store.set(makeRecentThreadsAtom('@me:example.org'), {
        type: 'BUMP',
        roomId: room.roomId,
        threadId: '$root',
        openedAt: 200,
      });
      await Promise.resolve();
    });

    expect(room.removeListener).not.toHaveBeenCalled();
    expect(room.on).not.toHaveBeenCalled();
  });

  it('only attaches listeners for added rooms when the joined room set grows', async () => {
    const roomFixtures = [
      makeRoom('!room-1:example.org'),
      makeRoom('!room-2:example.org'),
      makeRoom('!room-3:example.org'),
      makeRoom('!room-4:example.org'),
    ];
    type FixtureRoom = (typeof roomFixtures)[number]['room'];
    const [room1, room2, room3, room4] = roomFixtures.map((fixture) => fixture.room) as [
      FixtureRoom,
      FixtureRoom,
      FixtureRoom,
      FixtureRoom,
    ];
    const mx = makeClient([room1, room2, room3, room4]);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, {
      type: 'INITIALIZE',
      rooms: [room1.roomId, room2.roomId, room3.roomId],
    });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    [room1, room2, room3, room4].forEach((room) => {
      room.on.mockClear();
      room.removeListener.mockClear();
    });

    await act(async () => {
      store.set(allRoomsAtom, { type: 'PUT', roomId: room4.roomId });
      await Promise.resolve();
    });

    expect(room1.removeListener).not.toHaveBeenCalled();
    expect(room2.removeListener).not.toHaveBeenCalled();
    expect(room3.removeListener).not.toHaveBeenCalled();
    expect(room1.on).not.toHaveBeenCalled();
    expect(room2.on).not.toHaveBeenCalled();
    expect(room3.on).not.toHaveBeenCalled();
    expect(room4.on).toHaveBeenCalledWith(RoomEvent.Timeline, expect.any(Function));
  });

  it('indexes existing threads in a newly joined room without waiting for a thread event', async () => {
    const { room: roomA } = makeRoom('!room-a:example.org');
    const { room: roomB } = makeRoom('!room-b:example.org');
    const { room: roomC } = makeRoomWithThreads('!room-c:example.org', [
      { id: '$c-root-1', body: 'C root one' },
      { id: '$c-root-2', body: 'C root two' },
    ]);
    const mx = makeClient([roomA, roomB, roomC]);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, {
      type: 'INITIALIZE',
      rooms: [roomA.roomId, roomB.roomId],
    });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(2);

    await act(async () => {
      store.set(allRoomsAtom, { type: 'PUT', roomId: roomC.roomId });
      await Promise.resolve();
    });
    await flushScheduledWork();

    const entries = store.get(crossRoomThreadIndexAtom).entries;
    expect(entries.has(getCrossRoomThreadIndexKey(roomC.roomId, '$c-root-1'))).toBe(true);
    expect(entries.has(getCrossRoomThreadIndexKey(roomC.roomId, '$c-root-2'))).toBe(true);
  });

  it('skips pending local-echo thread roots and indexes the later server event id', async () => {
    const roomId = '!room:example.org';
    const pendingRoot = makeEvent({
      id: `~${roomId}:txn-1`,
      body: 'Pending local root',
      roomId,
      status: 'sending',
    });
    const pendingThread = makeThread(pendingRoot);
    const { room } = makeRoom(roomId, { rootId: pendingRoot.getId() ?? '' });
    room.getThreads.mockReturnValue([pendingThread]);
    room.getThread.mockImplementation((threadRootId: string) =>
      threadRootId === pendingRoot.getId() ? pendingThread : null
    );
    room.findEventById.mockImplementation((eventId: string) =>
      eventId === pendingRoot.getId() ? pendingRoot : undefined
    );

    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);

    await act(async () => {
      room.emit(ThreadEvent.New, pendingThread);
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);

    const serverRoot = makeEvent({
      id: '$server-root',
      body: 'Server root',
      roomId,
      status: null,
    });
    const serverThread = makeThread(serverRoot);
    room.getThreads.mockReturnValue([serverThread]);
    room.getThread.mockImplementation((threadRootId: string) =>
      threadRootId === '$server-root' ? serverThread : null
    );
    room.findEventById.mockImplementation((eventId: string) =>
      eventId === '$server-root' ? serverRoot : undefined
    );

    await act(async () => {
      room.emit(ThreadEvent.New, serverThread);
      await Promise.resolve();
    });
    await flushScheduledWork();

    const entries = store.get(crossRoomThreadIndexAtom).entries;
    expect(entries.has(getCrossRoomThreadIndexKey(room.roomId, pendingRoot.getId() ?? ''))).toBe(
      false
    );
    expect(entries.has(getCrossRoomThreadIndexKey(room.roomId, '$server-root'))).toBe(true);
  });

  it('promotes an own pending first reply when its local echo arrives before SDK thread events', async () => {
    const roomId = '!room:example.org';
    const relationEvents: MatrixEvent[] = [];
    const pendingReply = makeEvent({
      id: '~pending-reply',
      body: 'Pending reply',
      roomId,
      sender: '@me:example.org',
      status: 'sending',
      threadRootId: '$root',
      ts: Date.now(),
    });
    const { room, thread } = makeRoom(roomId, { relationEvents });
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    expect(thread.events).toHaveLength(0);
    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();

    const initialEntry = store
      .get(crossRoomThreadIndexAtom)
      .entries.get(getCrossRoomThreadIndexKey(room.roomId, '$root'));
    expect(initialEntry?.threadRecord.status.replyCount).toBe(0);
    expect(initialEntry?.threadRecord.status.hasPendingSend).toBe(false);
    expect(isCrossRoomThreadEntryEligible(initialEntry!)).toBe(false);

    await act(async () => {
      relationEvents.push(pendingReply);
      room.emit(RoomEvent.LocalEchoUpdated, pendingReply, room);
      await Promise.resolve();
    });
    await flushScheduledWork();

    const entry = store
      .get(crossRoomThreadIndexAtom)
      .entries.get(getCrossRoomThreadIndexKey(room.roomId, '$root'));
    expect(entry?.threadRecord.status.replyCount).toBe(0);
    expect(entry?.threadRecord.status.hasPendingSend).toBe(true);
    expect(entry?.lastActivityTs).toBe(pendingReply.getTs());
    expect(isCrossRoomThreadEntryEligible(entry!)).toBe(true);
  });

  it('removes a room from the index when membership leaves', async () => {
    const { room } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(1);

    room.getMyMembership.mockReturnValue('leave');
    await act(async () => {
      mx.emit(RoomEvent.MyMembership, room);
      await Promise.resolve();
    });

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
  });

  it('removes stale entries when a room leaves the joined room set', async () => {
    const { room } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(1);

    await act(async () => {
      store.set(allRoomsAtom, { type: 'DELETE', roomId: room.roomId });
      await Promise.resolve();
    });

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
    expect(room.removeListener).toHaveBeenCalledWith(RoomEvent.Timeline, expect.any(Function));
  });

  it('does not resurrect a removed room from queued dirty or global state events', async () => {
    const { room, thread } = makeRoom();
    const mx = makeClient(room);
    matrixClientMock.mockReturnValue(mx);
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });

    await act(async () => {
      create(React.createElement(Provider, { store }, React.createElement(HookProbe)));
    });
    await flushScheduledWork();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(1);

    await act(async () => {
      room.emit(ThreadEvent.Update, thread);
      store.set(allRoomsAtom, { type: 'DELETE', roomId: room.roomId });
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);

    await act(async () => {
      mx.emit(
        RoomStateEvent.Events,
        makeEvent({
          id: '$tags',
          content: {},
          eventType: MINDROOM_THREAD_TAGS_EVENT,
          roomId: room.roomId,
        }),
        { roomId: room.roomId }
      );
      await Promise.resolve();
    });
    await flushScheduledWork();

    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
  });
});
