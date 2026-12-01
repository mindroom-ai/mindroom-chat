import 'fake-indexeddb/auto';
import {
  ClientEvent,
  createClient,
  Direction,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
  type Thread,
} from 'matrix-js-sdk';
import { UNSIGNED_THREAD_ID_FIELD } from 'matrix-js-sdk/lib/@types/event';
import { expect, it, vi } from 'vitest';
import {
  saveThreadEventsToCache,
  loadThreadCachedSnapshot,
  persistThreadEventCacheSnapshot,
} from '../event-store/cache/eventRepository';
import { serializeEventsForCache } from '../event-store/cache/eventCacheEditUtils';
import { getSyncedEdit, keepSyncedEdits } from '../matrix/client/syncedEdits';
import { threadForkContent } from '../event-store/threads/threadFork';
import { getKnownThreadReplyCount } from '../event-store/threads/threadRecord';
import { mergeThreadHistoryEvents } from './fork/loadThreadHistory';
import { hydrateThreadFromCache, refreshLatestThreadSlice } from './open/threadOpenCacheController';
import { createBackfillScheduler, enqueueThreadBackfillJob } from '../event-store/engine';
import {
  readThreadConversationHistory,
  summarizeConversationHistory,
} from './loadFullThreadConversationCost';

const loadFullThreadConversationCost = async (
  args: Parameters<typeof readThreadConversationHistory>[0] & {
    viewerId?: string;
    ignoredUserIds: ReadonlySet<string>;
  }
) => {
  const history = await readThreadConversationHistory(args);
  return {
    history,
    cost: summarizeConversationHistory(args, history),
    failed: !history.own.complete || history.prefix?.complete !== true,
  };
};

it.each([false, true])(
  'reads a disconnected thread without changing its SDK cursor (cycle=%s)',
  async (cycle) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@viewer:example.org' });
    const room = new Room('!room:example.org', mx, '@viewer:example.org');
    const event = (id: number) => ({
      event_id: `$event${id}`,
      type: 'm.room.message',
      room_id: room.roomId,
      origin_server_ts: id,
      sender: '@mindroom_code:example.org',
      unsigned: {},
      content:
        id === 0
          ? { body: 'Root', msgtype: 'm.text' }
          : {
              body: `Reply ${id}`,
              msgtype: 'm.text',
              'm.relates_to': { rel_type: RelationType.Thread, event_id: '$event0' },
              'io.mindroom.ai_run': { version: 1, cost: { usd: '0.01' } },
            },
    });
    const root = new MatrixEvent(event(0));
    const latest = new MatrixEvent(event(55));
    const timelineSet = room.getUnfilteredTimelineSet();
    const live = timelineSet.getLiveTimeline();
    live.setPaginationToken('unlinked-tail', Direction.Backward);
    const thread = {
      rootEvent: root,
      events: [latest],
      timelineSet,
      getUnfilteredTimelineSet: () => timelineSet,
    };
    vi.spyOn(room, 'getThread').mockReturnValue(thread as unknown as Thread);
    const relations = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation(async (_room, _thread, _rel, _type, options) => {
        const id = options?.from ? Number(options.from) : 55;
        return {
          chunk: [event(id)],
          next_batch: cycle && id === 53 ? '54' : id > 1 ? String(id - 1) : undefined,
        };
      });
    const scheduler = createBackfillScheduler();
    const background = !cycle
      ? enqueueThreadBackfillJob({ mx, scheduler, room, threadId: '$event0' })
      : undefined;
    const result = await loadFullThreadConversationCost({
      mx,
      room,
      threadId: '$event0',
      sessionId: undefined,
      scheduler,
      ignoredUserIds: new Set(),
      viewerId: '@viewer:example.org',
      liveEvents: thread.events,
      isCurrent: () => true,
    });
    if (cycle) {
      expect(relations).toHaveBeenCalledTimes(3);
      expect(result.failed).toBe(true);
    } else {
      expect((await background)?.nextBatchToken).toBe('5');
      expect(relations).toHaveBeenCalledTimes(105);
      expect(result.failed).toBe(false);
      expect(result.cost?.byEventId.get('$event55')).toEqual({
        usd: 0.55,
        replyCount: 55,
        hasUnknownCost: false,
      });
    }
    expect(thread.events).toEqual([latest]);
    expect(live.getPaginationToken(Direction.Backward)).toBe('unlinked-tail');
  }
);

const fixture = (sessionId = 'stale-cost') => {
  const viewerId = '@viewer:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewerId });
  const room = new Room('!room:example.org', mx, viewerId);
  const threadId = '$root';
  const raw = (id: string, ts: number, cost?: number) => ({
    type: 'm.room.message',
    event_id: id,
    room_id: room.roomId,
    sender: '@mindroom_code:example.org',
    origin_server_ts: ts,
    unsigned: {},
    content: {
      body: id,
      msgtype: 'm.text',
      ...(cost
        ? {
            'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
            'io.mindroom.ai_run': { version: 1, cost: { usd: cost } },
          }
        : {}),
    },
  });
  const root = raw(threadId, 1);
  const current = raw('$current', 3, 2);
  vi.spyOn(room, 'findEventById').mockImplementation((id) =>
    id === threadId ? new MatrixEvent(root) : undefined
  );
  const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [current] });
  const args = {
    mx,
    room,
    sessionId,
    threadId,
    viewerId,
    ignoredUserIds: new Set<string>(),
    scheduler: createBackfillScheduler(),
    isCurrent: () => true,
  };
  const readCache = () =>
    loadThreadCachedSnapshot({
      sessionId,
      roomId: room.roomId,
      threadId,
      limit: 100,
      maxPages: 1,
      mapEvent: mx.getEventMapper(),
    });
  const save = (
    events: Partial<IEvent>[],
    options: {
      rootEvent?: Partial<IEvent>;
      expected?: number;
      before?: string;
      id?: string;
    } = {}
  ) =>
    saveThreadEventsToCache(
      sessionId,
      room.roomId,
      options.id ?? threadId,
      events,
      options.rootEvent ?? root,
      options.before ?? null,
      !options.before,
      !options.before,
      options.expected ?? events.length,
      options.before ? undefined : true
    );
  const edit = (
    id: string,
    ts: number,
    newContent: Partial<IEvent>['content'],
    target = '$current'
  ) => ({
    ...raw(id, ts),
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: target },
      'm.new_content': newContent,
    },
  });
  return { args, edit, raw, root, relations, readCache, save };
};

it.each(['tombstone', 'standalone'] as const)(
  'keeps a thread-attributed %s redaction out of the live room timeline',
  async (kind) => {
    const { args, raw, relations, save } = fixture(`detached-redaction-${kind}`);
    const removed = raw('$removed', 2, 1);
    const current = raw('$current', 3, 2);
    const redaction = { ...raw('$redact', 4), type: 'm.room.redaction', redacts: removed.event_id };
    const attribution = { [UNSIGNED_THREAD_ID_FIELD.name]: args.threadId };
    if (kind === 'tombstone') {
      await save(
        [
          { ...removed, content: {}, unsigned: { ...attribution, redacted_because: redaction } },
          current,
        ],
        { expected: 1 }
      );
    } else {
      relations.mockResolvedValue({
        chunk: [redaction, current, { ...removed, unsigned: attribution }],
      });
    }
    const live = args.room.getLiveTimeline();
    expect(live.getEvents()).toEqual([]);

    const history = await readThreadConversationHistory(args);
    expect(history.own.complete).toBe(true);
    expect(history.own.events.map((event) => event.getId())).toEqual(['$root', '$current']);
    expect(relations).toHaveBeenCalledTimes(kind === 'tombstone' ? 0 : 1);
    expect(live.getEvents()).toEqual([]);
  }
);

it.each([undefined, 2])(
  'refreshes, persists, and reopens a partial thread without claiming complete coverage (reply count: %s)',
  async (expected) => {
    const { args, raw, root, relations } = fixture(`partial-round-trip-${expected}`);
    const { mx, room, sessionId, threadId } = args;
    const current = raw('$current', 3, 2);
    const sdkRoot = new MatrixEvent(root);
    const timelineSet = room.getUnfilteredTimelineSet();
    const events = [new MatrixEvent(current)];
    if (expected !== undefined) {
      sdkRoot.setUnsigned({ 'm.relations': { 'm.thread': { count: expected } } });
      const ordinary = raw('$ordinary', 2, 4);
      events.unshift(
        new MatrixEvent({
          ...ordinary,
          content: {
            ...ordinary.content,
            'm.relates_to': { 'm.in_reply_to': { event_id: threadId } },
          },
          unsigned: { [UNSIGNED_THREAD_ID_FIELD.name]: threadId },
        })
      );
    }
    vi.spyOn(room, 'getThread').mockReturnValue({
      rootEvent: sdkRoot,
      events,
      timelineSet,
      getUnfilteredTimelineSet: () => timelineSet,
    } as unknown as Thread);
    let committed: Promise<void | boolean> | undefined;
    const refresh = await refreshLatestThreadSlice(
      {
        mx,
        room,
        shouldAbortRefresh: () => false,
        persistThreadEventCache: (
          id,
          rows,
          rootEvent,
          beforeTokenForEarliest,
          tailLoaded,
          snapshotComplete,
          expectedReplyCount
        ) => {
          committed = persistThreadEventCacheSnapshot({
            sessionId,
            room,
            threadId: id,
            events: rows,
            rootEvent,
            beforeTokenForEarliest,
            tailLoaded,
            snapshotComplete,
            expectedReplyCount,
          }).write;
        },
      },
      threadId
    );
    expect(refresh).toMatchObject({ snapshotComplete: false, hasMoreCachedBack: false });
    expect(await committed).toBe(true);

    const reopened = await hydrateThreadFromCache(
      { mx, room, sessionId, isCurrentThread: () => true },
      threadId
    );
    expect(reopened?.snapshotComplete).toBe(false);
    expect(reopened?.expectedReplyCount).toBe(expected);
    if (expected !== undefined) {
      expect(reopened?.hydratedEvents?.map((event) => event.getId())).toContain('$ordinary');
    }
    relations.mockResolvedValue({ chunk: [current, raw('$older', 2, 1)] });
    const loaded = await loadFullThreadConversationCost(args);
    expect(relations).toHaveBeenCalledOnce();
    expect(loaded.cost?.complete).toBe(true);
    expect(loaded.cost?.byEventId.get('$current')).toEqual({
      usd: 3,
      replyCount: 2,
      hasUnknownCost: false,
    });
  }
);

it('does not resurrect a cached $1 reply missing from the exhausted $2 server snapshot', async () => {
  const { args, raw, readCache, save } = fixture();
  const stale = raw('$stale', 2, 1);
  await save([stale], { before: 'partial' });
  const staleRendered = new MatrixEvent(stale);
  const result = await loadFullThreadConversationCost({ ...args, liveEvents: [staleRendered] });
  expect(result.cost?.complete).toBe(true);
  expect(result.cost?.byEventId.get('$current')?.usd).toBe(2);
  expect(result.cost?.byEventId.has('$stale')).toBe(false);
  // The already-open viewport still has the cached row; only genuine new SDK events can add IDs.
  const arrived = new MatrixEvent(raw('$arrived', 4, 3));
  expect(
    mergeThreadHistoryEvents(result.history.own, [staleRendered, arrived], [arrived]).map((event) =>
      event.getId()
    )
  ).toEqual(['$root', '$current', '$arrived']);
  const cache = await readCache();
  expect(cache?.snapshotComplete).not.toBe(true);
  expect(cache?.events.map((event) => event.getId())).toEqual(['$root', '$stale']);
});

it('excludes recursively fetched replies and edits belonging to a different thread', async () => {
  const { args, raw, edit, relations } = fixture('nested-other-thread');
  const roomReply = raw('$other-thread', 2, 4);
  const otherRoot = {
    ...roomReply,
    unsigned: { [UNSIGNED_THREAD_ID_FIELD.name]: args.threadId },
    content: {
      ...roomReply.content,
      'm.relates_to': { 'm.in_reply_to': { event_id: args.threadId } },
    },
  };
  const otherReply = raw('$other-reply', 3, 1);
  otherReply.content['m.relates_to'] = { rel_type: RelationType.Thread, event_id: '$other-thread' };
  const page = {
    chunk: [
      raw('$current', 5, 2),
      edit('$other-edit', 4, otherReply.content, '$other-reply'),
      otherReply,
      otherRoot,
    ],
    recursion_depth: 2,
  };
  relations.mockResolvedValue(page);

  const result = await loadFullThreadConversationCost(args);
  expect(result.history.own.events.map((event) => event.getId())).toEqual(['$root', '$current']);
  expect(result.history.own.edits).toEqual([]);
  expect(result.cost?.complete).toBe(true);
  expect(result.cost?.byEventId.get('$current')).toEqual({
    usd: 2,
    replyCount: 1,
    hasUnknownCost: false,
  });
});

it('keeps the live root count unchanged and trusts an exhausted drain over stale counts', async () => {
  const { args, root, raw, readCache, save } = fixture('stale-count');
  const summary = (count: number) => ({ 'm.relations': { 'm.thread': { count } } });
  const liveRoot = new MatrixEvent({ ...root, unsigned: summary(4) });
  vi.mocked(args.room.findEventById).mockImplementation((id) =>
    id === args.threadId ? liveRoot : undefined
  );
  await save([raw('$current', 3, 2)], {
    rootEvent: { ...root, unsigned: summary(8) },
    expected: 8,
  });
  const result = await loadFullThreadConversationCost(args);
  expect(getKnownThreadReplyCount(liveRoot)).toBe(4);
  expect(result.failed).toBe(false);
  expect(result.cost?.complete).toBe(true);
  expect(result.cost?.byEventId.get('$current')?.usd).toBe(2);
  expect((await readCache())?.expectedReplyCount).toBe(8);
});

it.each([false, true])(
  'borrows earlier standalone edit cost without SDK relations (encrypted=%s)',
  async (encrypted) => {
    const { args, relations, raw } = fixture(`edit-cost-${encrypted}`);
    const original = {
      ...raw('$current', 3),
      content: {
        msgtype: 'm.text',
        body: '$current',
        'm.relates_to': { rel_type: RelationType.Thread, event_id: args.threadId },
      },
    };
    const relation = { rel_type: RelationType.Replace, event_id: '$current' };
    const edit = (id: string, ts: number, content: Record<string, unknown>) => ({
      ...raw(id, ts),
      content: {
        'm.relates_to': relation,
        'm.new_content': { msgtype: 'm.text', body: id, ...content },
      },
    });
    const finish = edit('$finish', 4, {
      'io.mindroom.ai_run': { version: 1, cost: { usd: '2' }, usage: { input_tokens: 10 } },
    });
    const manual = edit('$manual', 5, {});
    const ciphertext = {
      ...finish,
      type: 'm.room.encrypted',
      content: { 'm.relates_to': relation, ciphertext: 'opaque' },
    };
    if (encrypted)
      vi.spyOn(args.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
        if (event.getId() === '$finish')
          event['setClearData']({ clearEvent: { type: finish.type, content: finish.content } });
      });
    relations.mockResolvedValue({ chunk: [manual, encrypted ? ciphertext : finish, original] });
    const result = await loadFullThreadConversationCost(args);
    expect(result.history.own.edits?.map((event) => event.getId())).toEqual(['$finish', '$manual']);
    expect(result.history.own.events.map((event) => event.getId())).toEqual(['$root', '$current']);
    expect(result.cost?.complete).toBe(true);
    expect(result.cost?.byEventId.get('$current')?.usd).toBe(2);
    expect(result.cost?.tokensByEventId.get('$current')?.counts).toEqual({ input: 10 });
  }
);

it('honors a fork parent reply already redacted in the room, even when the cache still has its body', async () => {
  const { args, raw, root, save } = fixture('room-redaction');
  const child = new MatrixEvent({
    ...raw('$child', 4),
    content: threadForkContent({ threadId: '$root', eventId: '$current' }),
  });
  const old = raw('$old', 2, 3);
  const redacted = new MatrixEvent(structuredClone(old));
  const redaction = new MatrixEvent({ type: 'm.room.redaction', redacts: '$old' });
  redacted.makeRedacted(redaction, args.room);
  const unsigned = redacted.getUnsigned();
  vi.mocked(args.room.findEventById).mockImplementation((id) =>
    id === '$child'
      ? child
      : id === '$old'
        ? redacted
        : id === '$root'
          ? new MatrixEvent(root)
          : undefined
  );
  await save([old, raw('$current', 3, 2)], { expected: 1 });
  const result = await loadFullThreadConversationCost({
    ...args,
    threadId: '$child',
    scheduler: undefined,
  });
  expect(result.history.prefix?.events.map((event) => event.getId())).toEqual([
    '$root',
    '$current',
  ]);
  expect(result.cost?.byEventId.get('$current')?.usd).toBe(2);
  expect(result.cost?.byEventId.has('$old')).toBe(false);
  expect(redacted.getUnsigned()).toBe(unsigned);
  expect(redacted.getContent().body).toBeUndefined();
});

it('does not reinstate an edit retained by the rendered row, SDK relations, and sync after a drain', async () => {
  const { args, raw, edit, relations } = fixture('removed-edit');
  const reply = raw('$current', 3, 1);
  const stale = new MatrixEvent(reply);
  const removed = new MatrixEvent(edit('$removed-edit', 4, raw('$current', 3, 3).content));
  const timeline = args.room.getUnfilteredTimelineSet();
  await timeline.relations.aggregateChildEvent(removed, timeline, stale);
  const stop = keepSyncedEdits(args.mx);
  try {
    args.mx.emit(ClientEvent.Event, removed);
    expect(getSyncedEdit('$current')).toBe(removed);
    expect(timeline.relations.getAllChildEventsForEvent('$current')).toContain(removed);
    const page = { chunk: [reply], recursion_depth: 1 };
    relations.mockResolvedValue(page);
    const result = await loadFullThreadConversationCost({
      ...args,
      liveEvents: [stale],
      revalidate: true,
    });
    expect(result.cost?.byEventId.get('$current')?.usd).toBe(1);
    expect(result.cost?.complete).toBe(true);
    expect(
      mergeThreadHistoryEvents(result.history.own, [stale], [stale]).at(-1)?.replacingEvent()
    ).toBeNull();
    const fresh = new MatrixEvent(edit('$fresh', 5, raw('$current', 3, 2).content));
    args.mx.emit(ClientEvent.Event, fresh);
    expect(summarizeConversationHistory(args, result.history)?.byEventId.get('$current')?.usd).toBe(
      2
    );
  } finally {
    stop();
    keepSyncedEdits(args.mx)();
  }
});

it.each([
  ['rendered replacement', 0],
  ['SDK relations', 0],
  ['SDK relations', undefined],
] as const)(
  'keeps a live finish edit from %s when recursion depth is %s',
  async (source, depth) => {
    const { args, raw, edit, relations } = fixture('shallow-relations');
    const older = raw('$older', 2, 1);
    const current = raw('$current', 3, 2);
    const live = new MatrixEvent(older);
    const finish = new MatrixEvent(edit('$finish', 4, raw('$older', 2, 3).content, '$older'));
    const timeline = args.room.getUnfilteredTimelineSet();
    if (source === 'rendered replacement') live.makeReplaced(finish);
    else await timeline.relations.aggregateChildEvent(finish, timeline, new MatrixEvent(older));
    const response =
      depth === undefined
        ? { chunk: [current, older] }
        : { chunk: [current, older], recursion_depth: depth };
    relations.mockResolvedValue(response);

    const absent = new MatrixEvent(raw('$absent', 1, 4));
    const result = await loadFullThreadConversationCost({
      ...args,
      liveEvents: [absent, live],
      revalidate: true,
    });
    expect(result.history.own.serverHead?.editsAuthoritative).toBe(false);
    expect(result.cost?.complete).toBe(true);
    expect(result.cost?.byEventId.has('$absent')).toBe(false);
    expect(result.cost?.byEventId.get('$current')?.usd).toBe(5);
  }
);

it('ignores pre-drain synced edits of replies outside the loaded window', async () => {
  const { args, raw, edit, relations } = fixture('off-window-edit');
  const current = raw('$current', 3, 2);
  // Sync still holds the edit, but the server has redacted it. Its later timestamp alone
  // must not allow it back into the exhausted history.
  const removed = new MatrixEvent(
    edit('$removed-off-window', 4, raw('$older', 2, 3).content, '$older')
  );
  const stop = keepSyncedEdits(args.mx);
  try {
    args.mx.emit(ClientEvent.Event, removed);
    expect(getSyncedEdit('$older')).toBe(removed);
    const page = { chunk: [current, raw('$older', 2, 1)], recursion_depth: 1 };
    relations.mockResolvedValue(page);
    const result = await loadFullThreadConversationCost({
      ...args,
      liveEvents: [new MatrixEvent(current)],
      revalidate: true,
    });
    expect(result.cost?.complete).toBe(true);
    expect(result.cost?.byEventId.get('$current')?.usd).toBe(3);
  } finally {
    stop();
    keepSyncedEdits(args.mx)();
  }
});

it('does not cancel a shared drain when the first reader closes', async () => {
  const { args, raw, relations } = fixture('shared-drain');
  let active = true;
  let finish!: (page: { chunk: IEvent[]; next_batch: string }) => void;
  relations.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const options = { ...args, revalidate: true };
  const closing = loadFullThreadConversationCost({ ...options, isCurrent: () => active });
  await vi.waitFor(() => expect(relations).toHaveBeenCalledOnce());
  const staying = loadFullThreadConversationCost(options);
  active = false;
  finish({ chunk: [raw('$older', 2, 1)], next_batch: 'last' });
  expect((await staying).cost?.byEventId.get('$current')?.usd).toBe(3);
  expect((await closing).history.own.complete).toBe(false);
  expect(relations).toHaveBeenCalledTimes(2);
});

it.each(['bundled', 'standalone'] as const)(
  'honors a %s cached redaction of a fork parent root without redacting the room copy',
  async (kind) => {
    const { args, raw, root, save } = fixture(`redacted-parent-${kind}`);
    const parent = new MatrixEvent({
      ...root,
      content: { ...root.content, body: 'Removed parent' },
    });
    const child = new MatrixEvent({
      ...raw('$child', 4),
      content: threadForkContent({ threadId: '$root', eventId: '$current' }),
    });
    const redaction = {
      ...raw('$redaction', 5),
      type: 'm.room.redaction',
      redacts: '$root',
      content: { redacts: '$root' },
    };
    vi.mocked(args.room.findEventById).mockImplementation((id) =>
      id === '$root' ? parent : id === '$child' ? child : undefined
    );
    await save([raw('$current', 3, 2), ...(kind === 'standalone' ? [redaction] : [])], {
      rootEvent:
        kind === 'bundled'
          ? { ...parent.event, unsigned: { redacted_because: redaction } }
          : parent.event,
      expected: 1,
    });
    const result = await loadFullThreadConversationCost({
      ...args,
      threadId: '$child',
      scheduler: undefined,
    });
    const shownRoot = result.history.prefix?.events.find((event) => event.getId() === '$root');
    expect(shownRoot).not.toBe(parent);
    expect(shownRoot?.isRedacted()).toBe(true);
    expect(shownRoot?.getContent().body).toBeUndefined();
    expect(parent.isRedacted()).toBe(false);
    expect(parent.getContent().body).toBe('Removed parent');
  }
);

it('borrows detached finish metadata without changing a live correction or later reads', async () => {
  const { args, raw, relations } = fixture('readonly-edit');
  const relation = { rel_type: RelationType.Replace, event_id: '$current' };
  const original = raw('$current', 3);
  const message = new MatrixEvent({
    ...original,
    content: {
      ...original.content,
      'm.relates_to': { rel_type: RelationType.Thread, event_id: args.threadId },
    },
  });
  const liveCorrection = new MatrixEvent({
    ...raw('$correction', 5),
    content: {
      'm.relates_to': relation,
      'm.new_content': { msgtype: 'm.text', body: 'Corrected' },
    },
  });
  const finish = {
    ...raw('$finish', 4),
    content: {
      'm.relates_to': relation,
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Finished',
        'io.mindroom.ai_run': { version: 1, cost: { usd: 2 } },
      },
    },
  };
  message.makeReplaced(liveCorrection);
  const timelineSet = args.room.getUnfilteredTimelineSet();
  await timelineSet.relations.aggregateChildEvent(liveCorrection, timelineSet, message);
  vi.spyOn(args.room, 'getThread').mockReturnValue({
    events: [message],
    timelineSet,
    getUnfilteredTimelineSet: () => timelineSet,
  } as unknown as Thread);
  vi.mocked(args.room.findEventById).mockImplementation((id) =>
    id === '$current'
      ? message
      : id === '$correction'
        ? liveCorrection
        : id === '$root'
          ? new MatrixEvent(raw('$root', 1))
          : undefined
  );
  relations.mockResolvedValue({ chunk: [finish, message.event as ReturnType<typeof raw>] });

  const loaded = await loadFullThreadConversationCost(args);
  expect(loaded.cost?.byEventId.get('$current')?.usd).toBe(2);
  // A correction arriving after the read makes the actual SDK reply win the render merge.
  const newCorrection = new MatrixEvent({
    ...liveCorrection.event,
    event_id: '$new-correction',
    origin_server_ts: 6,
  });
  message.makeReplaced(newCorrection);
  expect(mergeThreadHistoryEvents(loaded.history.own, [], [message]).at(-1)).toBe(message);
  expect(
    summarizeConversationHistory(args, loaded.history, [message])?.byEventId.get('$current')?.usd
  ).toBe(2);
  expect(liveCorrection.getContent()['m.new_content']).toEqual({
    msgtype: 'm.text',
    body: 'Corrected',
  });
  expect(newCorrection.getContent()['m.new_content']).toEqual({
    msgtype: 'm.text',
    body: 'Corrected',
  });
  expect(JSON.stringify(serializeEventsForCache(args.room, [message]))).not.toContain(
    'io.mindroom.ai_run'
  );

  relations.mockResolvedValue({ chunk: [message.event as ReturnType<typeof raw>] });
  expect((await loadFullThreadConversationCost(args)).cost?.byEventId.has('$current')).not.toBe(
    true
  );
});

const encrypt = <T extends Pick<IEvent, 'type' | 'content'>>(clear: T) => ({
  ...clear,
  type: 'm.room.encrypted',
  content: { ciphertext: 'opaque', 'm.relates_to': clear.content['m.relates_to'] },
});

const clearData = (event: MatrixEvent, clear: Pick<IEvent, 'type' | 'content'>) =>
  event['setClearData']({ clearEvent: { type: clear.type, content: clear.content } });

it('decrypts a cached bundled edit using the containing reply’s room', async () => {
  const { args, raw, edit, relations, save } = fixture('bundled-room');
  const priced = raw('$current', 3, 2);
  const original = { ...priced, content: { ...priced.content } };
  delete original.content['io.mindroom.ai_run'];
  const finish = edit('$finish', 4, priced.content);
  const bundle = { ...encrypt(finish), room_id: undefined };
  const encryptedReply = {
    ...encrypt(original),
    unsigned: { 'm.relations': { 'm.replace': bundle } },
  };
  await save([encryptedReply]);
  const decrypt = vi.spyOn(args.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.getRoomId() !== args.room.roomId) return;
    clearData(event, event.getId() === '$finish' ? finish : original);
  });
  const result = await loadFullThreadConversationCost(args);
  expect(
    decrypt.mock.calls.some(
      ([event]) => event.getId() === '$finish' && event.getRoomId() === args.room.roomId
    )
  ).toBe(true);
  expect(result.cost?.complete).toBe(true);
  expect(result.cost?.byEventId.get('$current')).toMatchObject({ usd: 2, hasUnknownCost: false });
  expect(relations).not.toHaveBeenCalled();
});

it('prefers decrypted SDK replies and edits to equal cached ciphertext on a cache-only read', async () => {
  const { args, raw, edit, relations, save } = fixture('readable-replies');
  const current = raw('$current', 3, 2);
  const finish = edit('$finish', 4, current.content);
  const cached = {
    ...encrypt(current),
    unsigned: { 'm.relations': { 'm.replace': encrypt(finish) } },
  };
  const live = new MatrixEvent(cached);
  const applied = new MatrixEvent(encrypt(finish));
  clearData(live, current);
  clearData(applied, finish);
  live.makeReplaced(applied);
  const earlier = raw('$earlier', 2, 1);
  const timelineSet = args.room.getUnfilteredTimelineSet();
  vi.spyOn(args.room, 'getThread').mockReturnValue({
    events: [new MatrixEvent(earlier), live],
    timelineSet,
    getUnfilteredTimelineSet: () => timelineSet,
  } as unknown as Thread);
  await save([earlier, cached]);

  const result = await loadFullThreadConversationCost({ ...args, scheduler: undefined });
  const shown = result.history.own.events.find((event) => event.getId() === '$current');
  expect(shown).not.toBe(live);
  expect(shown?.getType()).toBe('m.room.message');
  expect(shown?.replacingEvent()).not.toBe(applied);
  expect(shown?.replacingEvent()?.getClearContent()).toEqual(finish.content);
  expect(result.cost?.complete).toBe(true);
  expect(result.cost?.byEventId.get('$current')).toMatchObject({ usd: 3, hasUnknownCost: false });
  expect(relations).not.toHaveBeenCalled();
});

it('reads a fork’s parent through the decrypted SDK root on a cache-only read', async () => {
  const { args, raw, root, relations, save } = fixture('readable-fork-root');
  const child = {
    ...raw('$fork', 3),
    content: { ...root.content, ...threadForkContent({ threadId: '$root', eventId: '$earlier' }) },
  };
  const cachedChild = encrypt(child);
  const liveChild = new MatrixEvent(cachedChild);
  clearData(liveChild, child);
  vi.mocked(args.room.findEventById).mockImplementation((id) =>
    id === '$fork' ? liveChild : id === '$root' ? new MatrixEvent(root) : undefined
  );
  const earlier = raw('$earlier', 2, 1);
  const current = raw('$current', 4, 2);
  current.content['m.relates_to'] = { rel_type: RelationType.Thread, event_id: '$fork' };
  await save([earlier]);
  await save([current], { rootEvent: cachedChild, id: '$fork' });

  const result = await loadFullThreadConversationCost({
    ...args,
    threadId: '$fork',
    scheduler: undefined,
  });
  expect(result.history.prefix?.events.map((event) => event.getId())).toEqual([
    '$root',
    '$earlier',
  ]);
  expect(result.cost?.complete).toBe(true);
  expect(result.cost?.byEventId.get('$current')?.usd).toBe(3);
  expect(relations).not.toHaveBeenCalled();
});
