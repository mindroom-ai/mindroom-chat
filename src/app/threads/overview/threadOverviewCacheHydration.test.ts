import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ClientEvent, createClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { getSyncedEdit, keepSyncedEdits } from '../../matrix/client/syncedEdits';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import { applyThreadOverviewCachedMetadataUpdates } from './threadOverviewCacheMetadata';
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

describe('resolveCachedOverviewUpdate', () => {
  const recordRoot = (root: MatrixEvent, history: ReturnType<typeof resolveCachedOverviewUpdate>) =>
    buildThreadRecord({
      room: makeRosteredRoom(),
      threadRootId: '$thread-root',
      threadRootEvent: root,
      history: history!,
    }).presentation.rootPreviewText;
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

  it('does not recheck a detached root edit for unrelated textless replies', () => {
    const { rootEvent, events } = cachedEditedRootPage;
    const rootId = rootEvent.event_id;
    const content = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
    const reads = (count: number) => {
      const edit = new MatrixEvent(events[0]);
      const relation = vi.spyOn(edit, 'getRelation');
      const replies = Array.from(
        { length: count },
        (_, i) =>
          new MatrixEvent({
            ...rootEvent,
            event_id: `$reply${i}`,
            origin_server_ts: 300 + i,
            content,
          })
      );
      const update = resolveFetchedRelationOverviewUpdate({
        rootId,
        room: makeRosteredRoom(),
        rootEvent: new MatrixEvent(rootEvent),
        events: [edit, ...replies],
      });
      expect(update?.root?.text).toBe('cached v2');
      expect(update?.messageCount).toBe(count);
      return relation.mock.calls.length;
    };
    expect(reads(64)).toBe(reads(1));
  });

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
    });

    expect(update).toMatchObject({
      root: { text: 'cached v2', edit: { eventId: '$root-edit-v2', ts: 200 } },
    });
  });

  it.each([
    ['Plant the mint', 'Plant the mint', '$newer'],
    ['Thinking…', 'cached v2', '$root-edit-v2'],
    ['---', undefined, '$newer'],
  ] as const)(
    'reopens and saves the Compact root after a newer %s edit',
    (body, expected, editId) => {
      const rootId = '$thread-root';
      const older = cachedEditedRootPage.events[0]!;
      const newer = {
        ...older,
        event_id: '$newer',
        origin_server_ts: 300,
        content: {
          ...older.content,
          body: `* ${body}`,
          'm.new_content': { msgtype: 'm.text', body },
        },
      };
      for (const [live, cached] of [
        [newer, older],
        [older, newer],
      ] as const) {
        const room = makeRosteredRoom();
        const copy = (edit?: typeof older) => {
          const event = new MatrixEvent({
            ...cachedEditedRootPage.rootEvent,
            room_id: room.roomId,
          });
          if (edit) event.makeReplaced(new MatrixEvent({ ...edit, room_id: room.roomId }));
          return event;
        };
        const rootEvent = copy(live);
        const readCache = (events = [cached]) =>
          resolveCachedOverviewUpdate({
            rootId,
            room,
            mapper: (raw) => new MatrixEvent(raw),
            cachedPage: { ...cachedEditedRootPage, events },
          })!;
        expect(readCache().root?.edit?.eventId).toBe(cached.event_id);
        // A first edit wins against the saved original, even for literal “Thinking…”.
        const original = readCache([]);
        expect(original.root?.text).toBe('live v1');
        expect(recordRoot(copy(newer), original)).toBe(body === '---' ? undefined : body);

        const mx = room.client;
        const stop = keepSyncedEdits(mx);
        onTestFinished(() => {
          stop();
          keepSyncedEdits(mx)();
        });
        mx.emit(ClientEvent.Event, new MatrixEvent({ ...newer, room_id: room.roomId }));
        expect(getSyncedEdit(rootId, mx)?.getId()).toBe('$newer');
        // Without an independently observed edit, sync still replaces the original.
        const lone = buildThreadRecord({ room, threadRootId: rootId, threadRootEvent: copy() });
        expect(lone.presentation.rootSource?.edit?.eventId).toBe('$newer');

        room.getUnfilteredTimelineSet().addLiveEvent(rootEvent, { addToState: false });
        const history = readCache();
        if (live === newer) expect.soft(history.root?.edit?.eventId).toBe(editId);
        const record = buildThreadRecord({ room, threadRootId: rootId, history });
        expect.soft(record.presentation.rootPreviewText).toBe(expected);

        const paired = buildThreadRecord({
          room,
          threadRootId: rootId,
          threadRootEvent: copy(cached),
        });
        expect.soft(paired.presentation.rootPreviewText).toBe(expected);

        const fetched = resolveFetchedRelationOverviewUpdate({
          room,
          rootId,
          rootEvent,
          events: [],
        });
        const rows = applyThreadOverviewCachedMetadataUpdates(room, new Map(), [history, fetched]);
        expect.soft(rows.get(rootId)?.root?.edit?.eventId).toBe(editId);

        room.redactedBundledEdits.add(older.event_id);
        expect(readCache().root?.edit?.eventId).toBe('$newer');
      }
    }
  );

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
    });

    expect(recordRoot(liveRoot, update)).toBe('cached complete');
  });

  it('reports a page independently of the current card', () => {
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
    });

    expect(update).toMatchObject({
      rootId: threadRootId,
      coverage: {
        eventCount: 1,
        oldestTs: 90,
        newestTs: 90,
        hasMoreBackward: false,
        relationSnapshotComplete: false,
        tailLoaded: false,
      },
    });
    expect(update?.activity).toBe(90);
    expect(update?.reply).toMatchObject({
      text: 'older cached reply',
      senderId: '@cached:example.org',
    });
    expect(update?.messageCount).toBe(1);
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

  it.each([
    [{}, false],
    [{ beforeToken: null }, true],
    [{ expectedReplyCount: 0 }, true],
    [{ snapshotComplete: true }, true],
    [{ relationSnapshotComplete: true }, true],
    [{ tailLoaded: true }, true],
  ] as const)('projects an empty page only with evidence (%j)', (metadata, covered) => {
    const update = resolveCachedOverviewUpdate({
      rootId: '$thread-root',
      room: makeRoom(),
      mapper: mapRawCachedEvent,
      cachedPage: { events: [], hasMoreBefore: false, ...metadata },
    });
    expect(!!update?.coverage).toBe(covered);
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
      const update = resolveCachedOverviewUpdate({
        rootId: '$thread-root',
        room: rostered ? makeRosteredRoom() : makeRoom(),
        mapper: (event) => new MatrixEvent(event),
        cachedPage: { ...cachedEditedRootPage, events: [edit] },
      });

      expect(update).toMatchObject({ coverage: { newestTs: 200 } });
      expect(update?.activity).toBe(ts ?? 50);
    }
  );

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
      beforeToken: null,
      expectedReplyCount: 1,
      relationSnapshotComplete: true,
      snapshotComplete: true,
      tailLoaded: true,
    });

    expect(update).toMatchObject({
      rootId: threadRootId,
      activity: 120,
      reply: { text: 'fresh fetched reply', senderId: '@fetched:example.org' },
      messageCount: 1,
      coverage: {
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
        beforeToken: 'older',
      });

      expect(update).toMatchObject({
        coverage: { eventCount: 2, oldestTs: 90, newestTs: 200, backwardToken: 'older' },
      });
      expect(update?.activity).toBe(90);
      expect(update?.reply?.eventId).toBe('$older-reply');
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
    });

    expect(update?.activity).toBe(ts ?? 90);
    expect(update?.coverage).toMatchObject({ eventCount: 1, newestTs: 90 });
    expect(reply.replacingEvent()).toBe(edit);
  });
});
