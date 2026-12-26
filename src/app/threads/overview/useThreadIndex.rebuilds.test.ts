// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import {
  createClient,
  MatrixEvent,
  ReceiptType,
  Room,
  RoomEvent,
  RoomMemberEvent,
  ThreadEvent,
  type IRoomTimelineData,
  type MatrixClient,
  type RoomMember,
  type Thread,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deleteCacheStoreDb, saveThreadEventsToCache } from '../../event-store/cache/db';
import { createThreadRecordChanges } from '../../event-store/threads/threadRecord';
import { keepHistoryReplies } from '../../event-store/timeline/classicHistoryReplies';
import {
  repaintTimelineRows,
  type RecalibrateFilterOpts,
  type Timeline,
} from '../../event-store/timeline/timelinePagination';
import { DIRECT_ROOM_TIMELINE_FILTER_STATE } from '../../event-store/timeline/roomTimelineViewState';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { useRoomRowEntries } from '../../timeline/roomTimelineRows';

const state = vi.hoisted(() => ({
  list: {
    threads: [] as unknown[],
    loading: true,
    loadedSuccessfully: true,
    fullyLoaded: true,
    retry: () => Promise.resolve(),
  },
  pinnedEvents: [] as unknown[],
  noWriters: new Map(),
  noEvents: [] as unknown[],
  pinnedIds: [] as string[],
  attachmentKeys: [] as string[],
}));

vi.mock(
  '../../triggers/useRoomTriggers',
  () => import('../../triggers/useRoomTriggers.test.shared')
);
vi.mock('./useRoomThreadList', () => ({ useRoomThreadList: () => state.list }));
vi.mock('../../plugins/relatedAttachments', () => ({
  useRelatedAttachmentKeys: () => state.attachmentKeys,
}));
vi.mock('./useRoomStandaloneRoots', () => {
  const result = {
    standaloneRoots: [],
    settled: true,
    loading: false,
    hasMore: false,
    loadMore: vi.fn(),
  };
  return { useRoomStandaloneRoots: () => result };
});
vi.mock('../usePinnedThreadEvents', () => ({ usePinnedThreadEvents: () => state.pinnedEvents }));
vi.mock('../../event-store/threads/useThreadPinning', () => ({
  usePinnedEventIds: () => state.pinnedIds,
}));
vi.mock('../../schedules/useScheduledTaskEvents', () => ({
  useScheduledTaskEvents: () => state.noEvents,
}));
vi.mock('../../event-store/threads/threadWriters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../event-store/threads/threadWriters')>()),
  useThreadWriters: () => state.noWriters,
}));
vi.mock('./threadIndexRecords', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./threadIndexRecords')>();
  return { buildThreadIndexRecordMaps: vi.fn(actual.buildThreadIndexRecordMaps) };
});

// eslint-disable-next-line import/first
import { buildThreadIndexRecordMaps } from './threadIndexRecords';
// eslint-disable-next-line import/first
import { useThreadIndex, type UseThreadIndexOptions } from './useThreadIndex';
// eslint-disable-next-line import/first
import { useThreadOverviewRefreshCounter } from './threadOverviewRefreshCounter';

let mx: MatrixClient;
let room: Room;

const root = (eventId: string, sender = '@alice:server') =>
  new MatrixEvent({
    type: 'm.room.message',
    room_id: room.roomId,
    event_id: eventId,
    sender,
    origin_server_ts: 1000,
    content: { msgtype: 'm.text', body: 'Anyone?' },
  });

const silentWake = (agent: string) => ({
  ...root('$wake', agent).event,
  origin_server_ts: 2000,
  content: {
    msgtype: 'm.text',
    body: 'Scheduled wake',
    'io.mindroom.silent_scheduled': true,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
  },
});

beforeEach(() => {
  vi.mocked(buildThreadIndexRecordMaps).mockClear();
  mx = createClient({ baseUrl: 'https://matrix.example', userId: '@me:server' });
  room = new Room('!room:server', mx, '@me:server');
  // A pinned root nobody answered: a zero-reply root of the Compact list.
  state.pinnedEvents = [root('$root')];
  state.pinnedIds = [];
  state.attachmentKeys = [];
  state.list = { ...state.list, loading: true };
});

afterEach(cleanup);

const options = (): UseThreadIndexOptions => ({
  room,
  threadId: undefined,
  eventId: undefined,
  focusedRoomOverviewRequested: false,
  compactViewRequested: true,
  effectiveViewMode: 'compact',
  linkedTimelines: [],
  renderableEventEntries: [],
  ignoredUsersSet: new Set(),
  hideMembershipEvents: false,
  hideNickAvatarEvents: false,
  showHiddenEvents: false,
  summaryMap: new Map(),
  threadResolutionMap: new Map(),
  currentUserId: '@me:server',
  requestedThreadFilterState: DIRECT_ROOM_TIMELINE_FILTER_STATE,
  threadSortFreezeState: null,
  overviewRefreshCounter: 0,
  overviewChanges: createThreadRecordChanges(),
  sessionId: 'session',
  mx,
  onStoreThreadSummary: () => undefined,
});

describe('useThreadIndex record builds', () => {
  it('recounts retained Classic replies after an explicit repaint of the same chain', () => {
    const key = 'org.example.source_id';
    state.attachmentKeys = [key];
    const timelinePart = room.getLiveTimeline();
    const reply = (id: string, msgtype: string, body: string) =>
      new MatrixEvent({
        ...root(id).event,
        origin_server_ts: 2000,
        content: {
          body,
          msgtype,
          url: 'mxc://server/photo',
          [key]: 'pair',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        },
      });
    const text = reply('$text', 'm.text', 'Text reply');
    const file = reply('$photo', 'm.file', 'Photo');
    timelinePart.getEvents().push(
      new MatrixEvent({
        ...root('$root').event,
        unsigned: {
          'm.relations': {
            'm.thread': {
              count: 2,
              latest_event: file.event,
              'io.mindroom.latest_reply': file.event,
            },
          },
        },
      })
    );
    const timeline = { linkedTimelines: [timelinePart], window: { anchors: [], followEnd: true } };
    const fixed = {
      ...options(),
      compactViewRequested: false,
      effectiveViewMode: 'classic' as const,
    };
    const filterOpts: RecalibrateFilterOpts = { ...fixed, showThreadRepliesInRoom: true };
    const { result, rerender } = renderHook(
      (snapshot: Timeline) => {
        const { renderableEventEntries } = useRoomRowEntries(filterOpts, snapshot);
        return useThreadIndex({ ...fixed, ...snapshot, renderableEventEntries });
      },
      { initialProps: timeline }
    );
    const record = () => result.current.normalThreadRecordMap.get('$root');
    expect(record()).toMatchObject({ presentation: { latestReplyPreviewText: 'Photo' } });

    expect(keepHistoryReplies(room, timelinePart, [text, file])).toEqual([text, file]);
    rerender(repaintTimelineRows(timeline));
    expect(record()).toMatchObject({
      foldedAttachmentReplies: 1,
      presentation: { latestReplyPreviewText: 'Text reply', messageCount: 2 },
    });
  });

  it('keeps only your own detached pinned root with For me on', () => {
    state.pinnedEvents = [root('$mine', room.myUserId), root('$other')];
    state.pinnedIds = ['$mine', '$other'];
    expect(state.pinnedIds.map((id) => room.findEventById(id))).toEqual([undefined, undefined]);
    expect(state.pinnedIds.map((id) => room.getThread(id))).toEqual([null, null]);

    const fixed = options();
    const { result, rerender } = renderHook(useThreadIndex, { initialProps: fixed });
    expect(result.current.compactOverviewOrdering.displayOrderedIds).toEqual(['$other', '$mine']);

    rerender({
      ...fixed,
      requestedThreadFilterState: { ...fixed.requestedThreadFilterState, forMe: true },
    });
    expect(result.current.compactOverviewOrdering.displayOrderedIds).toEqual(['$mine']);
  });

  it('builds no record again when only the thread list stops loading', () => {
    const fixed = options();
    const { result, rerender } = renderHook(useThreadIndex, { initialProps: fixed });
    expect(result.current.compactThreadRootData.ids).toEqual(['$root']);
    expect(result.current.threadListSettled).toBe(false);
    const builds = vi.mocked(buildThreadIndexRecordMaps).mock.calls.length;
    const records = result.current.compactThreadRecordMap;

    state.list = { ...state.list, loading: false };
    rerender(fixed);

    expect(result.current.threadListSettled).toBe(true);
    expect(vi.mocked(buildThreadIndexRecordMaps).mock.calls.length).toBe(builds);
    expect(result.current.compactThreadRecordMap).toBe(records);
  });

  it('rebuilds a Compact preview when discovery grants or revokes trust in a silent wake', () => {
    const agent = '@helper:server';
    const wake = silentWake(agent);
    state.pinnedEvents = [
      new MatrixEvent({
        ...root('$root').event,
        unsigned: {
          'm.relations': {
            'm.thread': { count: 1, latest_event: wake, 'io.mindroom.latest_reply': wake },
          },
        },
      }),
    ];
    const { result } = renderHook(useThreadIndex, { initialProps: options() });
    const record = () => result.current.compactThreadRecordMap.get('$root');
    const untrusted = record();
    expect(untrusted?.presentation.latestReplyPreviewText).toBe('Scheduled wake');

    try {
      act(() => setKnownMindroomAgents(room.myUserId, new Set([agent])));
      const trusted = record();
      expect(trusted).toBeDefined();
      expect(trusted).not.toBe(untrusted);
      expect(trusted?.presentation.latestReplyPreviewText).toBeUndefined();

      act(() => setKnownMindroomAgents(room.myUserId, new Set()));
      expect(record()).not.toBe(trusted);
      expect(record()?.presentation.latestReplyPreviewText).toBe('Scheduled wake');
    } finally {
      act(() => setKnownMindroomAgents(room.myUserId, new Set()));
    }
  });

  it('re-derives a Compact preview hydrated from cache when discovery trust changes', async () => {
    const agent = '@helper:server';
    const sessionId = 'overview-cache-silent-wake';
    await saveThreadEventsToCache(sessionId, room.roomId, '$root', [silentWake(agent)]);
    const { result, unmount } = renderHook(useThreadIndex, {
      initialProps: { ...options(), sessionId },
    });
    const record = () => result.current.compactThreadRecordMap.get('$root');
    try {
      await waitFor(() => {
        expect(record()?.presentation.latestReplyPreviewText).toBe('Scheduled wake');
        expect(record()?.presentation.lastSenderId).toBe(agent);
        expect(record()?.presentation.messageCount).toBe(1);
      });
      expect(room.getThread('$root')).toBeNull();
      expect(room.findEventById('$wake')).toBeUndefined();

      act(() => setKnownMindroomAgents(room.myUserId, new Set([agent])));
      expect(record()?.presentation.latestReplyPreviewText).toBeUndefined();
      await waitFor(() => {
        expect(record()?.eventBounds?.newestTs).toBe(2000);
        expect(record()?.presentation.latestReplyPreviewText).toBeUndefined();
        expect(record()?.presentation.lastSenderId).toBeUndefined();
        expect(record()?.presentation.messageCount).toBe(0);
      });

      act(() => setKnownMindroomAgents(room.myUserId, new Set()));
      await waitFor(() => {
        expect(record()?.presentation.latestReplyPreviewText).toBe('Scheduled wake');
        expect(record()?.presentation.lastSenderId).toBe(agent);
        expect(record()?.presentation.messageCount).toBe(1);
      });
    } finally {
      unmount();
      setKnownMindroomAgents(room.myUserId, new Set());
      await deleteCacheStoreDb(sessionId);
    }
  });

  it('updates fallback reply counts and participants on discovery without a timeline event', () => {
    const agent = '@helper:server';
    const timeline = room.getLiveTimeline();
    // The wake is in linked history, but has not been added to an SDK thread.
    timeline.getEvents().push(new MatrixEvent(silentWake(agent)));
    const { result } = renderHook(useThreadIndex, {
      initialProps: { ...options(), linkedTimelines: [timeline] },
    });
    const replyCount = () => result.current.threadReplyCountMap.get('$root') ?? 0;
    const participants = () => result.current.threadParticipantMap.get('$root') ?? [];
    expect(replyCount()).toBe(1);
    expect(participants()).toEqual([agent]);

    try {
      act(() => setKnownMindroomAgents(room.myUserId, new Set([agent])));
      expect(replyCount()).toBe(0);
      expect(participants()).toEqual([]);

      act(() => setKnownMindroomAgents(room.myUserId, new Set()));
      expect(replyCount()).toBe(1);
      expect(participants()).toEqual([agent]);
    } finally {
      act(() => setKnownMindroomAgents(room.myUserId, new Set()));
    }
  });

  it('counts are not settled on the render that turns the thread list off', () => {
    state.list = { ...state.list, loading: false, loadedSuccessfully: true };
    const { result, rerender } = renderHook(useThreadIndex, { initialProps: options() });
    expect(result.current.threadListSettled).toBe(true);
    // The unfiltered Threads view lists no thread list. Its first render still reads the list's
    // last load, which the list resets only after that render.
    rerender({ ...options(), compactViewRequested: false, effectiveViewMode: 'threaded' });
    expect(result.current.threadListSettled).toBe(false);
  });

  it('keeps no record from before a thread was open', () => {
    const fixed = options();
    const { result, rerender } = renderHook(useThreadIndex, { initialProps: fixed });
    const before = result.current.compactThreadRecordMap.get('$root');
    expect(before).toBeDefined();

    rerender({ ...fixed, threadId: '$root' });
    expect(result.current.compactThreadRecordMap.size).toBe(0);
    rerender(fixed);

    expect(result.current.compactThreadRecordMap.get('$root')).toBeDefined();
    expect(result.current.compactThreadRecordMap.get('$root')).not.toBe(before);
  });

  // The index as the room view runs it: the room's events raise the count and say what changed.
  const renderListeningIndex = () => {
    state.pinnedEvents = [root('$a'), root('$b')];
    const fixed = options();
    let first: ReadonlyMap<string, unknown> | undefined;
    const hook = renderHook(() => {
      const { overviewRefreshCounter, overviewChanges } = useThreadOverviewRefreshCounter(
        room,
        undefined
      );
      const index = useThreadIndex({ ...fixed, overviewRefreshCounter, overviewChanges });
      first ??= index.compactThreadRecordMap;
      return index;
    });
    const records = () => hook.result.current.compactThreadRecordMap;
    expect([...records().keys()]).toEqual(['$b', '$a']);
    // The listeners count once when they start, which builds every record again: the room may
    // have changed between the first build and the listeners.
    expect(first?.get('$b')).toBeDefined();
    expect(records().get('$b')).not.toBe(first?.get('$b'));
    return records;
  };
  const receiptOf = (userId: string) =>
    new MatrixEvent({
      type: 'm.receipt',
      room_id: room.roomId,
      content: { $other: { [ReceiptType.Read]: { [userId]: { ts: 2000 } } } },
    });

  it('builds the record of the thread an update is for, and keeps the others', () => {
    const records = renderListeningIndex();
    const before = records();

    act(() => {
      room.emit(ThreadEvent.Update, { id: '$a' } as Thread);
    });

    expect(records()).not.toBe(before);
    expect(records().get('$a')).not.toBe(before.get('$a'));
    expect(records().get('$b')).toBe(before.get('$b'));
  });

  it("keeps every record on someone else's receipt, and builds each on the reader's", () => {
    const records = renderListeningIndex();
    const before = records();

    act(() => {
      room.emit(RoomEvent.Receipt, receiptOf('@alice:server'), room);
    });

    expect(records()).not.toBe(before);
    expect(records().get('$a')).toBe(before.get('$a'));
    expect(records().get('$b')).toBe(before.get('$b'));

    act(() => {
      room.emit(RoomEvent.Receipt, receiptOf('@me:server'), room);
    });

    expect(records().get('$a')).not.toBe(before.get('$a'));
    expect(records().get('$b')).not.toBe(before.get('$b'));
  });

  it('builds every record when a member of the room took a new name, in a room where nothing more happens', () => {
    const records = renderListeningIndex();
    const before = records();
    const member = new MatrixEvent({
      type: 'm.room.member',
      room_id: room.roomId,
      state_key: '@alice:server',
      content: { membership: 'join', displayname: 'Alice B' },
    });

    act(() => {
      mx.emit(RoomMemberEvent.Name, member, { roomId: room.roomId } as RoomMember, 'Alice');
    });

    expect(records().get('$a')).not.toBe(before.get('$a'));
    expect(records().get('$b')).not.toBe(before.get('$b'));
  });

  it('builds every record when a page of history brings a member event, in a room where nothing more happens', () => {
    const records = renderListeningIndex();
    const before = records();
    // The name a member had before they left, which their records show from then on.
    const joined = new MatrixEvent({
      type: 'm.room.member',
      room_id: room.roomId,
      event_id: '$joined',
      state_key: '@alice:server',
      content: { membership: 'join', displayname: 'Alice' },
    });

    act(() => {
      room.emit(RoomEvent.Timeline, joined, room, true, false, {} as IRoomTimelineData);
    });

    expect(records().get('$a')).not.toBe(before.get('$a'));
    expect(records().get('$b')).not.toBe(before.get('$b'));
  });
});
