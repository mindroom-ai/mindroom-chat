import {
  applyThreadOverviewCachedMetadataUpdates,
  createEmptyThreadOverviewCachedMetadata,
} from './threadOverviewCacheMetadata';
import 'fake-indexeddb/auto';
import {
  loadCachedThreadSubmissionEvidence,
  loadCachedOpeningSubmissions,
} from '../../event-store/cache/threadSubmissionCache';
import { loadLatestCachedThreadEventsBatch } from '../../event-store/cache/eventRepository';
import { deleteCacheStoreDb, saveThreadEventsToCache } from '../../event-store/cache/db';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import { SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { describe, expect, it } from 'vitest';
import { createClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import type { ThreadRecord } from '../../event-store/threads/types';
import { THREAD_SUMMARY_METADATA_KEY } from '../../matrix/protocol/threadSummary';
import {
  buildCachedOverviewCoverage,
  resolveFetchedRelationOverviewUpdate,
  resolveCachedOverviewUpdate,
} from './threadOverviewCacheHydration';

type RawCachedEvent = {
  event_id: string;
  origin_server_ts: number;
  sender?: string;
  content?: Record<string, unknown>;
  threadRootId?: string;
  relation?: { rel_type?: string; event_id?: string };
};

const makeEvent = (
  eventId: string,
  opts: {
    sender?: string;
    ts?: number;
    type?: string;
    content?: Record<string, unknown>;
    isThreadRoot?: boolean;
    threadRootId?: string;
    relation?: { rel_type?: string; event_id?: string };
  } = {}
) =>
  ({
    event: {
      event_id: eventId,
      room_id: '!room:example.org',
      type: opts.type ?? 'm.room.message',
      origin_server_ts: opts.ts ?? 0,
      sender: opts.sender ?? '@alice:example.org',
      content: {
        ...(opts.content ?? { body: eventId, msgtype: 'm.text' }),
        ...(opts.relation ? { 'm.relates_to': opts.relation } : {}),
      },
    },
    isThreadRoot: opts.isThreadRoot ?? false,
    threadRootId: opts.threadRootId,
    getContent: () => opts.content ?? { body: eventId, msgtype: 'm.text' },
    getId: () => eventId,
    getRelation: () => opts.relation,
    getSender: () => opts.sender ?? '@alice:example.org',
    getTs: () => opts.ts ?? 0,
    getType: () => opts.type ?? 'm.room.message',
    getUnsigned: () => ({}),
    isRedacted: () => false,
    isRedaction: () => false,
    replacingEvent: () => undefined,
    getThread: () => undefined,
  }) as unknown as MatrixEvent;

const makeRoom = (events: MatrixEvent[] = []): Room =>
  ({
    roomId: '!room:example.org',
    findEventById: (eventId: string) => events.find((event) => event.getId() === eventId),
    getMember: (userId: string) => ({ rawDisplayName: userId }),
    getThread: () => null,
    getUnfilteredTimelineSet: () => ({
      relations: {
        getChildEventsForEvent: () => undefined,
      },
    }),
  }) as unknown as Room;

const makeRosteredRoom = () => {
  const roomId = '!room:example.org';
  const viewer = '@reader:example.org';
  const router = '@mindroom_router:example.org';
  const agent = '@alice:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewer });
  const room = new Room(roomId, mx, viewer);
  const state = (type: string, stateKey: string, content: object, sender = router) =>
    new MatrixEvent({ type, room_id: roomId, sender, state_key: stateKey, content });
  room.currentState.setStateEvents([
    state('m.room.create', '', { room_version: '11' }),
    state('m.room.power_levels', '', { users: { [router]: 100 } }),
    state(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
    state(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts: [agent] }),
    state('m.room.member', agent, { membership: 'join' }, agent),
  ]);
  return room;
};

const mapRawCachedEvent = (rawEvent: IEvent): MatrixEvent => {
  const raw = rawEvent as RawCachedEvent;

  return makeEvent(raw.event_id, {
    content: raw.content,
    relation: raw.relation,
    sender: raw.sender,
    threadRootId: raw.threadRootId,
    ts: raw.origin_server_ts,
  });
};

const makeRecord = (overrides: Partial<ThreadRecord> = {}): ThreadRecord => ({
  roomId: '!room:example.org',
  threadRootId: '$thread-root',
  rootEventId: '$thread-root',
  presentation: {
    summaryInfo: undefined,
    summaryText: undefined,
    rootPreviewText: 'root preview',
    latestReplyPreviewText: 'live reply',
    lastSenderId: '@live:example.org',
    lastSenderDisplayName: 'Live',
    messageCount: 5,
    participantIds: [],
    replyParticipantIds: [],
    primarySummaryText: 'root preview',
    recentThreadSummaryText: 'root preview',
    ...overrides.presentation,
  },
  status: {
    isKnownThreadRoot: true,
    replyCount: 5,
    isResolved: false,
    isUnread: false,
    isStreaming: false,
    scheduledTaskCount: 0,
    lastActivityTs: 100,
    tags: [],
    ...overrides.status,
  },
  cache: {
    eventCount: 0,
    relationSnapshotComplete: false,
    tailLoaded: false,
  },
  absoluteIndex: 0,
  ...overrides,
});

describe('resolveCachedOverviewUpdate', () => {
  const cachedEditedRootPage = {
    rootEvent: {
      event_id: '$thread-root',
      origin_server_ts: 50,
      sender: '@alice:example.org',
      type: 'm.room.message',
      content: { body: 'live v1', msgtype: 'm.text' },
    },
    events: [
      {
        event_id: '$root-edit-v2',
        origin_server_ts: 200,
        sender: '@alice:example.org',
        type: 'm.room.message',
        content: {
          body: '* cached v2',
          msgtype: 'm.text',
          'm.new_content': { body: 'cached v2', msgtype: 'm.text' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$thread-root' },
        },
      },
    ],
    hasMoreBefore: false,
  };

  it('uses a newer cached root edit over healthy-looking stale SDK text', () => {
    const liveRoot = new MatrixEvent({
      event_id: '$thread-root',
      origin_server_ts: 50,
      sender: '@alice:example.org',
      type: 'm.room.message',
      content: { body: 'live v1', msgtype: 'm.text' },
    });

    const update = resolveCachedOverviewUpdate({
      rootId: '$thread-root',
      room: makeRoom([liveRoot]),
      mapper: (rawEvent) => new MatrixEvent(rawEvent),
      cachedPage: cachedEditedRootPage,
      currentRootEvent: liveRoot,
      showCompactRoomView: true,
      compactCachedThreadRootBodyMap: new Map(),
      compactThreadRootBodyMap: new Map([['$thread-root', 'live v1']]),
    });

    expect(update).toMatchObject({
      nextPreview: 'cached v2',
      nextPreviewSourceTs: 200,
    });
  });

  it('does not replace a newer live root edit with stale cache text', () => {
    const liveRoot = new MatrixEvent({
      event_id: '$thread-root',
      origin_server_ts: 50,
      sender: '@alice:example.org',
      type: 'm.room.message',
      content: { body: 'live v1', msgtype: 'm.text' },
    });
    liveRoot.makeReplaced(
      new MatrixEvent({
        event_id: '$root-edit-v3',
        origin_server_ts: 300,
        sender: '@alice:example.org',
        type: 'm.room.message',
        content: {
          body: '* live v3',
          msgtype: 'm.text',
          'm.new_content': { body: 'live v3', msgtype: 'm.text' },
          'm.relates_to': { rel_type: 'm.replace', event_id: '$thread-root' },
        },
      })
    );

    const update = resolveCachedOverviewUpdate({
      rootId: '$thread-root',
      room: makeRoom([liveRoot]),
      mapper: (rawEvent) => new MatrixEvent(rawEvent),
      cachedPage: cachedEditedRootPage,
      currentRootEvent: liveRoot,
      showCompactRoomView: true,
      compactCachedThreadRootBodyMap: new Map(),
      compactThreadRootBodyMap: new Map([['$thread-root', 'live v3']]),
    });

    expect(update?.nextPreview).toBeUndefined();
    expect(update?.nextPreviewSourceTs).toBeUndefined();
  });

  it('uses complete cached text when newer live text is still a streaming placeholder', () => {
    const liveRoot = new MatrixEvent({
      event_id: '$thread-root',
      origin_server_ts: 300,
      sender: '@alice:example.org',
      type: 'm.room.message',
      content: { body: 'Thinking...  ⋯', msgtype: 'm.text' },
    });
    const cachedPage = {
      rootEvent: {
        event_id: '$thread-root',
        origin_server_ts: 200,
        sender: '@alice:example.org',
        type: 'm.room.message',
        content: { body: 'cached complete', msgtype: 'm.text' },
      },
      events: [],
      hasMoreBefore: false,
    };

    const update = resolveCachedOverviewUpdate({
      rootId: '$thread-root',
      room: makeRoom([liveRoot]),
      mapper: (rawEvent) => new MatrixEvent(rawEvent),
      cachedPage,
      currentRootEvent: liveRoot,
      showCompactRoomView: true,
      compactCachedThreadRootBodyMap: new Map(),
      compactThreadRootBodyMap: new Map([['$thread-root', 'Thinking...  ⋯']]),
    });

    expect(update).toMatchObject({
      nextPreview: 'cached complete',
      nextPreviewSourceTs: 200,
    });
  });

  it('uses the ThreadRecord snapshot to avoid downgrading from older cached reply metadata', () => {
    const threadRootId = '$thread-root';
    const rootEvent = makeEvent(threadRootId, { isThreadRoot: true, ts: 10 });
    const room = makeRoom([rootEvent]);

    const update = resolveCachedOverviewUpdate({
      rootId: threadRootId,
      room,
      mapper: mapRawCachedEvent,
      cachedPage: {
        events: [
          {
            event_id: '$cached-reply',
            origin_server_ts: 90,
            sender: '@cached:example.org',
            content: { body: 'older cached reply', msgtype: 'm.text' },
            threadRootId,
            relation: { rel_type: 'm.thread', event_id: threadRootId },
          } as RawCachedEvent,
        ],
        hasMoreBefore: false,
      },
      currentRecord: makeRecord(),
      currentRootEvent: rootEvent,
      showCompactRoomView: false,
      compactCachedThreadRootBodyMap: new Map(),
      compactThreadRootBodyMap: new Map(),
    });

    expect(update).toMatchObject({
      rootId: threadRootId,
      nextCacheCoverage: {
        eventCount: 1,
        oldestTs: 90,
        newestTs: 90,
        hasMoreBackward: false,
        relationSnapshotComplete: false,
        tailLoaded: false,
      },
    });
    expect(update?.nextActivityTs).toBeUndefined();
    expect(update?.nextReplyPreviewText).toBeUndefined();
    expect(update?.nextLastSenderId).toBeUndefined();
    expect(update?.nextMessageCount).toBeUndefined();
  });

  it('derives ThreadRecord cache coverage from cached overview pages', () => {
    expect(
      buildCachedOverviewCoverage({
        events: [
          { event_id: '$a', origin_server_ts: 200 },
          { event_id: '$b', origin_server_ts: 100 },
        ],
        hasMoreBefore: true,
        beforeToken: 'older',
        expectedReplyCount: 7,
        relationSnapshotComplete: true,
        snapshotComplete: false,
        tailLoaded: true,
      })
    ).toMatchObject({
      eventCount: 2,
      oldestTs: 100,
      newestTs: 200,
      backwardToken: 'older',
      hasMoreBackward: true,
      expectedReplyCount: 7,
      relationSnapshotComplete: true,
      snapshotComplete: false,
      tailLoaded: true,
    });
  });

  it('does not treat an empty cache miss as record coverage', () => {
    const threadRootId = '$thread-root';
    const rootEvent = makeEvent(threadRootId, { isThreadRoot: true, ts: 10 });
    const room = makeRoom([rootEvent]);

    expect(
      resolveCachedOverviewUpdate({
        rootId: threadRootId,
        room,
        mapper: mapRawCachedEvent,
        cachedPage: {
          events: [],
          hasMoreBefore: false,
        },
        currentRecord: makeRecord(),
        currentRootEvent: rootEvent,
        showCompactRoomView: false,
        compactCachedThreadRootBodyMap: new Map(),
        compactThreadRootBodyMap: new Map(),
      })
    ).toBeNull();
  });

  it('forgets previous submission evidence after an empty cache refresh, not a failed opening read', () => {
    const rootId = '$thread-root';
    const root = new MatrixEvent({
      event_id: rootId,
      room_id: '!room:example.org',
      type: 'm.room.message',
      sender: '@alice:example.org',
      content: {
        msgtype: 'm.file',
        body: 'photo',
        [SUBMISSION_CONTENT_KEY]: { id: 'upload', more: true },
      },
    });
    const previous = createEmptyThreadOverviewCachedMetadata();
    previous.submissionEventsMap!.set(rootId, [makeEvent('$stale')]);
    const options = {
      room: makeRoom([root]),
      rootId,
      mapper: mapRawCachedEvent,
      cachedPage: { events: [], hasMoreBefore: false },
      currentRootEvent: root,
      hadSubmissionEvidence: true,
      showCompactRoomView: false,
      compactCachedThreadRootBodyMap: new Map(),
      compactThreadRootBodyMap: new Map(),
    };
    expect(resolveCachedOverviewUpdate(options)).toBeNull();
    const update = resolveCachedOverviewUpdate({ ...options, openingSubmissionEvents: [] })!;
    expect(update.nextSubmissionEvents).toEqual([]);
    expect(
      applyThreadOverviewCachedMetadataUpdates(previous, [update], {
        includeCompactRootBody: false,
      }).submissionEventsMap?.has(rootId)
    ).toBe(false);
  });

  it.each([
    ['streaming', { 'io.mindroom.stream_status': 'streaming' }, undefined, true],
    ['silent scheduled', { 'io.mindroom.silent_scheduled': true }, undefined, true],
    ['ordinary marked', { 'io.mindroom.silent_scheduled': true }, 200, false],
  ] as const)(
    'uses the correct activity for a cached %s edit',
    (_label, metadata, ts, rostered) => {
      const originalEdit = cachedEditedRootPage.events[0]!;
      const edit = {
        ...originalEdit,
        content: { ...originalEdit.content, ...metadata },
      };
      const currentRecord = makeRecord();
      currentRecord.status.isStreaming = true;
      const update = resolveCachedOverviewUpdate({
        rootId: '$thread-root',
        room: rostered ? makeRosteredRoom() : makeRoom(),
        mapper: (event) => new MatrixEvent(event),
        cachedPage: { ...cachedEditedRootPage, events: [edit] },
        currentRecord,
        showCompactRoomView: true,
        compactCachedThreadRootBodyMap: new Map(),
        compactThreadRootBodyMap: new Map(),
      });

      expect(update).toMatchObject({ nextCacheCoverage: { newestTs: 200 } });
      expect(update?.nextActivityTs).toBe(ts);
    }
  );

  it('uses a cached opening caption outside the overview tail without extending tail coverage', async () => {
    const sessionId = 'overview-submission';
    const room = makeRosteredRoom();
    const marked = (more: boolean) => ({ [SUBMISSION_CONTENT_KEY]: { id: 'upload', more } });
    const rootId = '$root';
    const child = (ts: number) => ({
      room_id: room.roomId,
      event_id: `$reply${ts}`,
      type: 'm.room.message',
      origin_server_ts: ts,
      sender: '@alice:example.org',
      content: {
        msgtype: ts === 40 ? 'm.image' : 'm.text',
        body: ts === 1 ? 'Submission caption' : `Reply ${ts}`,
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        ...(ts === 1 ? marked(false) : {}),
        ...(ts >= 40 && { [SUBMISSION_CONTENT_KEY]: { id: 'reply-upload', more: ts === 40 } }),
      },
    });
    const rawRoot = {
      room_id: room.roomId,
      event_id: rootId,
      sender: '@alice:example.org',
      type: 'm.room.message',
      origin_server_ts: 0,
      content: { msgtype: 'm.image', body: 'upload.png', ...marked(true) },
      unsigned: { 'm.relations': { 'm.thread': { count: 41, latest_event: child(41) } } },
    };
    const root = new MatrixEvent(rawRoot);
    try {
      await saveThreadEventsToCache(
        sessionId,
        room.roomId,
        rootId,
        Array.from({ length: 41 }, (_, i) => child(i + 1)),
        rawRoot
      );
      const tail = (
        await loadLatestCachedThreadEventsBatch(sessionId, room.roomId, [rootId], 32)
      ).get(rootId)!;
      expect(tail.events.some((event) => event.event_id === '$reply1')).toBe(false);
      const head = await loadCachedOpeningSubmissions(sessionId, room, [root]);
      expect(head.get(rootId)?.map((event) => event.getId())).toEqual(['$reply1']);
      const allThreadsEvidence = await loadCachedThreadSubmissionEvidence(sessionId, room, [root]);
      expect(new Set(allThreadsEvidence.get(rootId)?.map((event) => event.getId()))).toEqual(
        new Set(['$reply1', '$reply40', '$reply41'])
      );
      const update = resolveCachedOverviewUpdate({
        rootId,
        room,
        mapper: (event) => new MatrixEvent(event),
        cachedPage: tail,
        currentRootEvent: root,
        openingSubmissionEvents: head.get(rootId),
        showCompactRoomView: true,
        compactCachedThreadRootBodyMap: new Map(),
        compactThreadRootBodyMap: new Map(),
      });
      expect(update?.nextCacheCoverage?.eventCount).toBe(tail.events.length);
      const record = buildThreadRecord({
        room,
        threadRootId: rootId,
        threadRootEvent: root,
        cachedSubmissionEvents: update?.nextSubmissionEvents,
      });
      expect(record.status).toMatchObject({ replyCount: 41, displayedReplyCount: 39 });
      expect(record.presentation.rootPreviewText).toBe('Submission caption');
    } finally {
      await deleteCacheStoreDb(sessionId);
    }
  });

  it('retains title events for the submission count from both cache and fetched relations', () => {
    const rootId = '$thread-root';
    const room = makeRoom();
    const reply = (id: string, content: Record<string, unknown>) => ({
      event_id: id,
      room_id: room.roomId,
      sender: '@agent:example.org',
      type: 'm.room.message',
      origin_server_ts: 20,
      content: {
        msgtype: 'm.notice',
        body: id,
        ...content,
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    });
    const raws = [reply('$title', { [THREAD_SUMMARY_METADATA_KEY]: true }), reply('$notice', {})];
    const events = raws.map((raw) => new MatrixEvent(raw));
    const cached = resolveCachedOverviewUpdate({
      rootId,
      room,
      mapper: (event) => new MatrixEvent(event),
      cachedPage: { events: raws, hasMoreBefore: false },
      showCompactRoomView: false,
      compactCachedThreadRootBodyMap: new Map(),
      compactThreadRootBodyMap: new Map(),
    });
    const fetched = resolveFetchedRelationOverviewUpdate({ rootId, room, events });
    expect(cached?.nextSubmissionEvents?.map((event) => event.getId())).toEqual(['$title']);
    expect(fetched?.nextSubmissionEvents).toEqual([events[0]]);
  });

  it('projects freshly fetched relation events directly into overview metadata', () => {
    const threadRootId = '$thread-root';
    const rootEvent = makeEvent(threadRootId, { isThreadRoot: true, ts: 10 });
    const replyEvent = makeEvent('$fetched-reply', {
      content: { body: 'fresh fetched reply', msgtype: 'm.text' },
      relation: { rel_type: 'm.thread', event_id: threadRootId },
      sender: '@fetched:example.org',
      threadRootId,
      ts: 120,
    });
    const room = makeRoom([rootEvent, replyEvent]);

    const update = resolveFetchedRelationOverviewUpdate({
      rootId: threadRootId,
      room,
      events: [replyEvent],
      rootEvent,
      currentRecord: makeRecord({
        presentation: {
          latestReplyPreviewText: undefined,
          messageCount: 0,
        },
        status: {
          lastActivityTs: 10,
          replyCount: 0,
        },
      } as Partial<ThreadRecord>),
      beforeToken: null,
      expectedReplyCount: 1,
      relationSnapshotComplete: true,
      snapshotComplete: true,
      tailLoaded: true,
    });

    expect(update).toMatchObject({
      rootId: threadRootId,
      nextActivityTs: 120,
      nextReplyPreviewText: 'fresh fetched reply',
      nextLastSenderId: '@fetched:example.org',
      nextMessageCount: 1,
      nextCacheCoverage: {
        eventCount: 1,
        oldestTs: 120,
        newestTs: 120,
        backwardToken: null,
        hasMoreBackward: false,
        expectedReplyCount: 1,
        relationSnapshotComplete: true,
        snapshotComplete: true,
        tailLoaded: true,
      },
    });
  });

  it.each([
    ['streaming edit', 'm.room.message', 'm.replace', { 'io.mindroom.stream_status': 'streaming' }],
    ['silent reply', 'm.room.message', 'm.thread', { 'io.mindroom.silent_scheduled': true }],
    ['silent edit', 'm.room.message', 'm.replace', { 'io.mindroom.silent_scheduled': true }],
    ['reaction', 'm.reaction', 'm.annotation', {}],
  ])(
    'keeps fetched %s in cache coverage but not activity or reply metadata',
    (_label, type, rel_type, metadata) => {
      const rootId = '$thread-root';
      const reply = makeEvent('$older-reply', {
        relation: { rel_type: 'm.thread', event_id: rootId },
        threadRootId: rootId,
        ts: 90,
      });
      const extraEvent = makeEvent('$fetched-event', {
        type,
        relation: { rel_type, event_id: rel_type === 'm.thread' ? rootId : reply.getId() },
        threadRootId: rootId,
        ts: 200,
        content: { body: 'Not activity', msgtype: 'm.text', ...metadata },
      });
      const update = resolveFetchedRelationOverviewUpdate({
        rootId,
        room: makeRosteredRoom(),
        events: [reply, extraEvent],
        currentRecord: makeRecord(),
        beforeToken: 'older',
      });

      expect(update).toMatchObject({
        nextCacheCoverage: { eventCount: 2, oldestTs: 90, newestTs: 200, backwardToken: 'older' },
      });
      expect(update?.nextActivityTs).toBeUndefined();
      expect(update?.nextReplyPreviewText).toBeUndefined();
      expect(update?.nextLastSenderId).toBeUndefined();
    }
  );

  it.each([
    ['streaming', undefined],
    ['completed', 200],
  ])('reads fetched reply activity with a %s replacement without changing it', (status, ts) => {
    const rootId = '$thread-root';
    const message = { type: 'm.room.message', sender: '@agent:example.org' };
    const reply = new MatrixEvent({
      ...message,
      event_id: '$reply',
      origin_server_ts: 90,
      content: { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } },
    });
    const edit = new MatrixEvent({
      ...message,
      event_id: '$edit',
      origin_server_ts: 200,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        'm.new_content': { body: 'Edited reply', msgtype: 'm.text' },
        'io.mindroom.stream_status': status,
      },
    });
    reply.makeReplaced(edit);

    const update = resolveFetchedRelationOverviewUpdate({
      rootId,
      room: makeRoom([reply]),
      events: [reply],
      currentRecord: makeRecord(),
    });

    expect(update?.nextActivityTs).toBe(ts);
    expect(update?.nextCacheCoverage).toMatchObject({ eventCount: 1, newestTs: 90 });
    expect(reply.replacingEvent()).toBe(edit);
  });
});
