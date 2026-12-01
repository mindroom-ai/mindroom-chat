import 'fake-indexeddb/auto';
import {
  createClient,
  Direction,
  MatrixEvent,
  RelationType,
  Room,
  type IEvent,
  type Thread,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  saveThreadEventsToCache,
  loadThreadCachedSnapshot,
} from '../event-store/cache/eventRepository';
import { serializeEventsForCache } from '../event-store/cache/eventCacheEditUtils';
import { threadForkContent } from '../event-store/threads/threadFork';
import { getKnownThreadReplyCount } from '../event-store/threads/threadRecord';
import { mergeThreadHistoryEvents } from './fork/loadThreadHistory';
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
  return { args, raw, root, relations, readCache };
};

it('does not resurrect a cached $1 reply missing from the exhausted $2 server snapshot', async () => {
  const { args, raw, root, readCache } = fixture();
  const stale = raw('$stale', 2, 1);
  await saveThreadEventsToCache(
    args.sessionId,
    args.room.roomId,
    args.threadId,
    [stale],
    root,
    'partial'
  );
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

it('keeps the live root count unchanged and trusts an exhausted drain over stale counts', async () => {
  const { args, root, raw, readCache } = fixture('stale-count');
  const summary = (count: number) => ({ 'm.relations': { 'm.thread': { count } } });
  const liveRoot = new MatrixEvent({ ...root, unsigned: summary(4) });
  vi.mocked(args.room.findEventById).mockImplementation((id) =>
    id === args.threadId ? liveRoot : undefined
  );
  await saveThreadEventsToCache(
    args.sessionId,
    args.room.roomId,
    args.threadId,
    [raw('$current', 3, 2)],
    { ...root, unsigned: summary(8) },
    null,
    true,
    true,
    8,
    true
  );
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
  const { args, raw, root } = fixture('room-redaction');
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
  await saveThreadEventsToCache(
    args.sessionId,
    args.room.roomId,
    '$root',
    [old, raw('$current', 3, 2)],
    root,
    null,
    true,
    true,
    1,
    true
  );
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

it('does not reinstate a rendered edit absent from an exhausted relations drain', async () => {
  const { args, raw, relations } = fixture('removed-edit');
  const reply = raw('$current', 3, 1);
  const stale = new MatrixEvent(reply);
  stale.makeReplaced(
    new MatrixEvent({
      ...raw('$removed-edit', 4),
      content: {
        'm.relates_to': { rel_type: RelationType.Replace, event_id: '$current' },
        'm.new_content': raw('$current', 3, 3).content,
      },
    })
  );
  relations.mockResolvedValue({ chunk: [reply] });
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
});

it.each(['bundled', 'standalone'] as const)(
  'honors a %s cached redaction of a fork parent root without redacting the room copy',
  async (kind) => {
    const { args, raw, root } = fixture(`redacted-parent-${kind}`);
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
    await saveThreadEventsToCache(
      args.sessionId,
      args.room.roomId,
      '$root',
      [raw('$current', 3, 2), ...(kind === 'standalone' ? [redaction] : [])],
      kind === 'bundled'
        ? { ...parent.event, unsigned: { redacted_because: redaction } }
        : parent.event,
      null,
      true,
      true,
      1,
      true
    );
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
  const { args, raw, root, relations } = fixture('bundled-room');
  const priced = raw('$current', 3, 2);
  const original = { ...priced, content: { ...priced.content } };
  delete original.content['io.mindroom.ai_run'];
  const finish = {
    ...raw('$finish', 4),
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$current' },
      'm.new_content': priced.content,
    },
  };
  const bundle = { ...encrypt(finish), room_id: undefined };
  const encryptedReply = {
    ...encrypt(original),
    unsigned: { 'm.relations': { 'm.replace': bundle } },
  };
  await saveThreadEventsToCache(
    args.sessionId,
    args.room.roomId,
    args.threadId,
    [encryptedReply],
    root,
    null,
    true,
    true,
    1,
    true
  );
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
  const { args, raw, root, relations } = fixture('readable-replies');
  const current = raw('$current', 3, 2);
  const finish = {
    ...raw('$finish', 4),
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: '$current' },
      'm.new_content': current.content,
    },
  };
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
  await saveThreadEventsToCache(
    args.sessionId,
    args.room.roomId,
    args.threadId,
    [earlier, cached],
    root,
    null,
    true,
    true,
    2,
    true
  );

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
  const { args, raw, root, relations } = fixture('readable-fork-root');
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
  const write = (id: string, reply: Partial<IEvent>, rootEvent: Partial<IEvent>) =>
    saveThreadEventsToCache(
      args.sessionId,
      args.room.roomId,
      id,
      [reply],
      rootEvent,
      null,
      true,
      true,
      1,
      true
    );
  await write('$root', earlier, root);
  await write('$fork', current, cachedChild);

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
