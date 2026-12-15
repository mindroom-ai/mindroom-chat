import {
  createClient,
  MatrixEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { SyncAccumulator, type ISyncResponse } from 'matrix-js-sdk/lib/sync-accumulator';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adoptCachedThreadRoot } from '../../event-store/sdk/cachedThreadRoots';
import { getThreadUnread } from '../../event-store/threads/roomThreadList';
import {
  exactThreadReceiptState,
  keepUnthreadedReceiptEvents,
  prepareThreadReceiptTarget,
  unthreadedReceiptReadTs,
} from '../receiptReadTs';
import { markThreadFinishAsRead } from '../../notifications/readReceipts';
import {
  keepEveryReceiptInSavedSync,
  readSavedReceiptEventTs,
  SAVED_RECEIPT_EVENT_TS_KEY,
  SAVED_THREAD_RECEIPT_TARGET_TS_KEY,
  trustSavedReceiptEvents,
} from './savedSyncReceipts';

const ROOM_ID = '!saved-receipts:example.org';
const READER = '@reader:example.org';
const WRITER = '@writer:example.org';

type RawReceipt = { ts: number; thread_id?: string };

/** One `m.receipt` event as the server sends it: one receipt of the reader. */
const receiptEvent = (eventId: string, type: ReceiptType, receipt: RawReceipt) => ({
  type: 'm.receipt',
  content: { [eventId]: { [type]: { [READER]: receipt } } },
});

/** The sync store after these syncs, saved and loaded again as a reload does. */
const savedAndLoaded = (syncs: ReturnType<typeof receiptEvent>[][]) => {
  const live = new SyncAccumulator();
  syncs.forEach((events, index) =>
    live.accumulate({
      next_batch: `s${index + 1}`,
      rooms: {
        join: {
          [ROOM_ID]: {
            ephemeral: { events },
            timeline: { events: [], prev_batch: 'p0' },
            state: { events: [] },
            account_data: { events: [] },
          },
        },
        invite: {},
        leave: {},
        knock: {},
      },
    } as unknown as Parameters<SyncAccumulator['accumulate']>[0])
  );
  const saved = live.getJSON();
  const loaded = new SyncAccumulator();
  loaded.accumulate(
    { next_batch: saved.nextBatch, rooms: saved.roomsData } as unknown as Parameters<
      SyncAccumulator['accumulate']
    >[0],
    true
  );
  const ephemeral = loaded.getJSON().roomsData.join[ROOM_ID]?.ephemeral.events ?? [];
  return ephemeral.map((event) => new MatrixEvent({ ...event, room_id: ROOM_ID }));
};

const message = (id: string, ts: number, threadId?: string) =>
  new MatrixEvent({
    event_id: id,
    room_id: ROOM_ID,
    sender: WRITER,
    type: 'm.room.message',
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(threadId
        ? { 'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId } }
        : {}),
    },
  });

/** The reader's room after a reload: two threads by the writer and the saved receipts. */
const reloadedRoom = async (receipts: MatrixEvent[]) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: READER });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(ROOM_ID, mx, READER);
  mx.store.storeRoom(room);
  const addThread = (rootId: string, rootTs: number) => {
    const root = message(rootId, rootTs);
    room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
    const reply = message(`${rootId}-reply`, rootTs + 100, rootId);
    return room.createThread(rootId, root, [reply], false);
  };
  const first = addThread('$first', 1000);
  const second = addThread('$second', 2000);
  await vi.waitFor(() => {
    expect(first.events.at(-1)?.getId()).toBe('$first-reply');
    expect(second.events.at(-1)?.getId()).toBe('$second-reply');
  });
  room.addEphemeralEvents(receipts);
  return { room, first, second, mx };
};

describe('keepEveryReceiptInSavedSync', () => {
  let previousThreadSupport: FeatureSupport;

  beforeEach(() => {
    previousThreadSupport = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    keepEveryReceiptInSavedSync();
  });

  afterEach(() => {
    Thread.hasServerSideSupport = previousThreadSupport;
    vi.restoreAllMocks();
  });

  it('keeps an unthreaded receipt on the event that a thread receipt also names', async () => {
    // The reader read the second thread, then marked the room read on its reply, the newest event.
    const receipts = savedAndLoaded([
      [receiptEvent('$second-reply', ReceiptType.Read, { ts: 3000, thread_id: '$second' })],
      [receiptEvent('$second-reply', ReceiptType.Read, { ts: 4000 })],
    ]);
    const { room, first, second } = await reloadedRoom(receipts);

    expect(room.getLastUnthreadedReceiptFor(READER)?.ts).toBe(4000);
    expect(getThreadUnread(first, READER)).toBe(false);
    expect(getThreadUnread(second, READER)).toBe(false);
  });

  it('keeps the newer public unthreaded receipt when the server repeats an older private one', async () => {
    // Marked read in public, then a private receipt elsewhere made the server send all private
    // receipts again, among them an older unthreaded one.
    const receipts = savedAndLoaded([
      [receiptEvent('$second-reply', ReceiptType.Read, { ts: 4000 })],
      [
        receiptEvent('$first', ReceiptType.ReadPrivate, { ts: 1050 }),
        receiptEvent('$first-reply', ReceiptType.ReadPrivate, { ts: 4500, thread_id: '$first' }),
      ],
    ]);
    const { room, second } = await reloadedRoom(receipts);

    expect(room.getLastUnthreadedReceiptFor(READER)?.ts).toBe(4000);
    expect(getThreadUnread(second, READER)).toBe(false);
  });

  it("keeps a thread's newer public receipt when the server repeats an older private one", async () => {
    const receipts = savedAndLoaded([
      [receiptEvent('$second-reply', ReceiptType.Read, { ts: 3000, thread_id: '$second' })],
      [receiptEvent('$second', ReceiptType.ReadPrivate, { ts: 2050, thread_id: '$second' })],
    ]);
    const { first, second } = await reloadedRoom(receipts);

    expect(getThreadUnread(second, READER)).toBe(false);
    expect(getThreadUnread(first, READER)).toBe(true);
  });

  it('saves no receipt event for a room without receipts', () => {
    expect(savedAndLoaded([[]])).toEqual([]);
  });

  const rawMsg = (id: string, ts: number) => ({
    event_id: id,
    room_id: ROOM_ID,
    sender: WRITER,
    type: 'm.room.message',
    origin_server_ts: ts,
    content: { msgtype: 'm.text', body: id },
  });

  const syncBatch = (
    nextBatch: string,
    timelineEvents: ReturnType<typeof rawMsg>[],
    ephemeralEvents: unknown[],
    { prevBatch = `p-${nextBatch}`, limited = false } = {}
  ) =>
    ({
      next_batch: nextBatch,
      rooms: {
        join: {
          [ROOM_ID]: {
            ephemeral: { events: ephemeralEvents },
            timeline: { events: timelineEvents, prev_batch: prevBatch, limited },
            state: { events: [] },
            account_data: { events: [] },
          },
        },
        invite: {},
        leave: {},
        knock: {},
      },
    }) as unknown as Parameters<SyncAccumulator['accumulate']>[0];

  const receiptFrom = (accumulator: SyncAccumulator, eventId: string, type = ReceiptType.Read) => {
    const ephemeral = accumulator.getJSON().roomsData.join[ROOM_ID]?.ephemeral.events ?? [];
    const content: Record<string, Record<string, Record<string, unknown>>> | undefined =
      ephemeral[0]?.content;
    return content?.[eventId]?.[type]?.[READER];
  };

  it('preserves receipt target origin_server_ts across maxTimelineEntries=40 pruning, server repeats, and multiple reloads', () => {
    const live = new SyncAccumulator({ maxTimelineEntries: 40 });
    live.accumulate(
      syncBatch(
        's1',
        Array.from({ length: 20 }, (_, i) => rawMsg(`$msg-${i + 1}`, 101 + i)),
        [receiptEvent('$msg-10', ReceiptType.Read, { ts: 200, thread_id: 'main' })]
      )
    );
    live.accumulate(
      syncBatch(
        's2',
        Array.from({ length: 20 }, (_, i) => rawMsg(`$msg-${i + 21}`, 121 + i)),
        []
      )
    );
    live.accumulate(
      syncBatch(
        's3',
        Array.from({ length: 5 }, (_, i) => rawMsg(`$msg-${i + 41}`, 141 + i)),
        []
      )
    );

    // `$msg-1..20` (including `$msg-10`) were pruned by SyncAccumulator.
    const saved1 = live.getJSON(true);
    expect(saved1.roomsData.join[ROOM_ID]?.timeline.events.map((e) => e.event_id)).not.toContain(
      '$msg-10'
    );
    expect(readSavedReceiptEventTs(receiptFrom(live, '$msg-10'))).toBe(110);

    // Reload #1 from IndexedDB, receive an unstamped server repeat for `$msg-10`, save, reload #2.
    const reload1 = new SyncAccumulator({ maxTimelineEntries: 40 });
    reload1.accumulate(
      { next_batch: saved1.nextBatch, rooms: saved1.roomsData } as unknown as Parameters<
        SyncAccumulator['accumulate']
      >[0],
      true
    );
    const repeatPayload = { ts: 210, thread_id: 'main' };
    reload1.accumulate(
      syncBatch(
        's4',
        [rawMsg('$msg-46', 146)],
        [receiptEvent('$msg-10', ReceiptType.Read, repeatPayload)]
      )
    );
    // Input payload must never be mutated.
    expect(SAVED_RECEIPT_EVENT_TS_KEY in repeatPayload).toBe(false);
    expect(readSavedReceiptEventTs(receiptFrom(reload1, '$msg-10'))).toBe(110);

    // When both scopes name the same event, the unthreaded receipt wins the saved slot.
    reload1.accumulate(
      syncBatch('unthreaded', [], [receiptEvent('$msg-10', ReceiptType.Read, { ts: 220 })])
    );
    expect(readSavedReceiptEventTs(receiptFrom(reload1, '$msg-10'))).toBe(110);

    const saved2 = reload1.getJSON(true);
    const reload2 = new SyncAccumulator({ maxTimelineEntries: 40 });
    reload2.accumulate(
      { next_batch: saved2.nextBatch, rooms: saved2.roomsData } as unknown as Parameters<
        SyncAccumulator['accumulate']
      >[0],
      true
    );
    expect(readSavedReceiptEventTs(receiptFrom(reload2, '$msg-10'))).toBe(110);
  });

  it('preserves receipt target origin_server_ts when a limited sync wipes the prior timeline', () => {
    const live = new SyncAccumulator({ maxTimelineEntries: 40 });
    live.accumulate(syncBatch('s1', [rawMsg('$old', 130)], []));
    // Receipt for `$old` arrives in the same limited sync that clears `_timeline`.
    live.accumulate(
      syncBatch(
        's2',
        [rawMsg('$after-gap', 300)],
        [receiptEvent('$old', ReceiptType.Read, { ts: 350 })],
        { limited: true }
      )
    );

    const saved = live.getJSON(true);
    expect(saved.roomsData.join[ROOM_ID]?.timeline.events.map((e) => e.event_id)).toEqual([
      '$after-gap',
    ]);
    expect(readSavedReceiptEventTs(receiptFrom(live, '$old'))).toBe(130);
  });

  it('strips untrusted saved_event_ts from live network receipts without mutating caller data', () => {
    const live = new SyncAccumulator({ maxTimelineEntries: 40 });
    const forgedUnknown = {
      ts: 500,
      thread_id: 'main',
      [SAVED_RECEIPT_EVENT_TS_KEY]: 999999,
    } as RawReceipt;
    live.accumulate(
      syncBatch(
        's1',
        [rawMsg('$known', 120)],
        [receiptEvent('$unknown', ReceiptType.Read, forgedUnknown)]
      )
    );

    expect(forgedUnknown[SAVED_RECEIPT_EVENT_TS_KEY as keyof RawReceipt]).toBe(999999);
    expect(readSavedReceiptEventTs(receiptFrom(live, '$unknown'))).toBeUndefined();

    // Forged value on a known event is replaced by the real origin_server_ts.
    const forgedKnown = {
      ts: 500,
      thread_id: 'main',
      [SAVED_RECEIPT_EVENT_TS_KEY]: 999999,
    } as RawReceipt;
    live.accumulate(syncBatch('s2', [], [receiptEvent('$known', ReceiptType.Read, forgedKnown)]));
    expect(forgedKnown[SAVED_RECEIPT_EVENT_TS_KEY as keyof RawReceipt]).toBe(999999);
    expect(readSavedReceiptEventTs(receiptFrom(live, '$known'))).toBe(120);
  });

  const connect = async (sync: SyncAccumulator) => {
    const { room, second, mx } = await reloadedRoom([]);
    Object.assign(mx.store, { backend: { syncAccumulator: sync } });
    mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
    keepUnthreadedReceiptEvents(mx);
    const receive = (id: string, data: RawReceipt, type = ReceiptType.Read) => {
      const receipt = receiptEvent(id, type, { thread_id: second.id, ...data });
      room.addReceipt(new MatrixEvent(receipt));
      sync.accumulate(syncBatch('sync', [], [receipt]));
      return receipt.content[id]?.[type]?.[READER];
    };
    return { room, second, mx, receive };
  };

  const edit = (id: string, ts: number, roomId = ROOM_ID) =>
    new MatrixEvent({
      ...message(id, ts).event,
      room_id: roomId,
      content: {
        msgtype: 'm.text',
        body: 'Edited reply',
        'm.new_content': { msgtype: 'm.text', body: 'Edited reply' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$second-reply' },
      },
    });

  it('persists a late hydrated edit, not a read of a detached preview, and survives redaction and reload', async () => {
    const sync = new SyncAccumulator();
    const { room, second, receive } = await connect(sync);
    receive('$edit', { ts: 5000 });
    const target = edit('$edit', 2400);
    const read = () => exactThreadReceiptState(room, READER, second.id, { thread: second });
    expect(read().readUpToTs).toBeUndefined();
    expect(getThreadUnread(second, READER)).toBe(true);
    expect(
      exactThreadReceiptState(room, READER, second.id, { thread: second, knownEvents: [target] })
        .readUpToTs
    ).toBe(2400);
    expect(readSavedReceiptEventTs(receiptFrom(sync, '$edit'))).toBeUndefined();

    room.addKnownEvent(target);
    expect(readSavedReceiptEventTs(receiptFrom(sync, '$edit'))).toBe(2400);
    target.makeRedacted(
      new MatrixEvent({ type: 'm.room.redaction', event_id: '$redaction', redacts: '$edit' }),
      room
    );
    expect(target.isRedacted()).toBe(true);
    receive('$edit', { ts: 5100 }, ReceiptType.ReadPrivate);
    receive('$other', { ts: 5200 });
    expect(getThreadUnread(second, READER)).toBe(false);
    room.forgetKnownEvent('$edit');

    const saved = sync.getJSON(true);
    const reload = new SyncAccumulator();
    reload.accumulate(
      { next_batch: saved.nextBatch, rooms: saved.roomsData } as Parameters<
        SyncAccumulator['accumulate']
      >[0],
      true
    );
    const warm = await connect(reload);
    const events = reload.getJSON().roomsData.join[ROOM_ID]!.ephemeral.events;
    trustSavedReceiptEvents(events);
    warm.room.addEphemeralEvents(events.map((event) => new MatrixEvent(event)));
    expect(warm.room.findEventById('$edit')).toBeUndefined();
    expect(getThreadUnread(warm.second, READER)).toBe(false);
    // Loaded evidence takes precedence over the saved proof.
    const loaded = edit('$edit', 2500);
    expect(
      exactThreadReceiptState(warm.room, READER, warm.second.id, { knownEvents: [loaded] })
        .readUpToTs
    ).toBe(2500);
  });

  const replayReceipts = (room: Room, sync: SyncAccumulator) => {
    const events = sync.getJSON().roomsData.join[ROOM_ID]!.ephemeral.events;
    trustSavedReceiptEvents(events);
    room.addEphemeralEvents(events.map((event) => new MatrixEvent(event)));
  };

  const reloadReceipts = (sync: SyncAccumulator) => {
    const { nextBatch, roomsData } = sync.getJSON(true);
    const reload = new SyncAccumulator();
    reload.accumulate({ next_batch: nextBatch, rooms: roomsData } as ISyncResponse, true);
    return reload;
  };

  it.each(['threaded only', 'also unthreaded'])(
    'keeps live and replayed receipt proof after cached root adoption (%s)',
    async (mode) => {
      const sync = new SyncAccumulator();
      const rootId = '$cached-root';
      const targetId = '$cached-edit';
      const unthreaded = mode === 'also unthreaded';
      const events = [receiptEvent(targetId, ReceiptType.Read, { ts: 5000, thread_id: rootId })];
      if (unthreaded) events.push(receiptEvent(targetId, ReceiptType.ReadPrivate, { ts: 5100 }));
      sync.accumulate(syncBatch('saved', [], events), true);
      const restore = async (saved: SyncAccumulator) => {
        const { room } = await connect(saved);
        const tail = message('$tail', unthreaded ? 2500 : 2300, rootId);
        const thread = room.createThread(rootId, undefined, [tail], false);
        await vi.waitFor(() => expect(thread.replyToEvent?.getId()).toBe('$tail'));
        replayReceipts(room, saved);
        return { room, thread };
      };
      const { room, thread } = await restore(sync);
      expect(thread.rootEvent).toBeUndefined();
      expect(getThreadUnread(thread, READER)).toBe(!unthreaded);
      expect(readSavedReceiptEventTs(receiptFrom(sync, targetId))).toBeUndefined();

      const parent = message('$cached-parent', 2200, rootId);
      const target = edit(targetId, 2400);
      target.event.content!['m.relates_to'] = { rel_type: 'm.replace', event_id: '$cached-parent' };
      parent.event.unsigned = { 'm.relations': { 'm.replace': target.event } };
      const root = message(rootId, 2100);
      root.event.unsigned = {
        'm.relations': { 'm.thread': { count: 2, latest_event: parent.event } },
      };
      adoptCachedThreadRoot(room, root);
      expect(thread.rootEvent).toBe(root);
      expect(room.findEventById(targetId)).toBeUndefined();
      expect(readSavedReceiptEventTs(receiptFrom(sync, targetId))).toBe(2400);
      expect(exactThreadReceiptState(room, READER, rootId).readUpToTs).toBe(2400);
      expect(getThreadUnread(thread, READER)).toBe(unthreaded);
      if (unthreaded) {
        expect(unthreadedReceiptReadTs(room, READER)).toBe(2400);
        expect(readSavedReceiptEventTs(receiptFrom(sync, targetId, ReceiptType.ReadPrivate))).toBe(
          2400
        );
        const advance = receiptEvent('$next', ReceiptType.Read, { ts: 5200, thread_id: rootId });
        room.addEphemeralEvents([new MatrixEvent(advance)]);
        sync.accumulate(syncBatch('advance', [], [advance]));
        expect(unthreadedReceiptReadTs(room, READER)).toBe(2400);
      }

      const warm = await restore(reloadReceipts(sync));
      expect(warm.thread.rootEvent).toBeUndefined();
      expect(warm.room.findEventById(targetId)).toBeUndefined();
      expect(exactThreadReceiptState(warm.room, READER, rootId).readUpToTs).toBe(2400);
      expect(getThreadUnread(warm.thread, READER)).toBe(unthreaded);
    }
  );

  it('keeps scoped proof both live and on replay when a batch replaces its public receipt', async () => {
    const sync = new SyncAccumulator();
    const scope = { thread_id: '$second' };
    const proof = receiptEvent('$edit', ReceiptType.Read, {
      ...scope,
      ts: 3000,
      [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: 2400,
    } as RawReceipt);
    sync.accumulate(syncBatch('saved', [], [proof]), true);
    const { room, second } = await connect(sync);
    replayReceipts(room, sync);
    expect(room.findEventById('$edit')).toBeUndefined();
    expect(exactThreadReceiptState(room, READER, second.id).readUpToTs).toBe(2400);

    const events = [
      receiptEvent('$next', ReceiptType.Read, { ...scope, ts: 5100 }),
      receiptEvent('$edit', ReceiptType.ReadPrivate, { ...scope, ts: 5200 }),
    ];
    room.addEphemeralEvents(events.map((event) => new MatrixEvent(event)));
    sync.accumulate(syncBatch('next', [], events));
    expect(exactThreadReceiptState(room, READER, second.id).readUpToTs).toBe(2400);
    expect(getThreadUnread(second, READER)).toBe(false);

    const reload = reloadReceipts(sync);
    const warm = await connect(reload);
    replayReceipts(warm.room, reload);
    expect(warm.room.findEventById('$edit')).toBeUndefined();
    expect(exactThreadReceiptState(warm.room, READER, second.id).readUpToTs).toBe(2400);
    expect(getThreadUnread(warm.second, READER)).toBe(false);
  });

  it.each(['advance first', 'unthreaded first', 'proof in batch'])(
    'keeps the live and replayed read boundary when an unthreaded receipt takes over (%s)',
    async (order) => {
      const sync = new SyncAccumulator();
      const { room, second, mx } = await connect(sync);
      const target = edit('$edit', 2400);
      const proof = receiptEvent('$edit', ReceiptType.Read, { thread_id: second.id, ts: 3000 });
      if (order === 'proof in batch') {
        prepareThreadReceiptTarget(room, ReceiptType.Read, second.id, target);
      } else {
        const initial = await connect(sync);
        initial.room.addKnownEvent(target);
        initial.receive('$edit', { ts: 3000 });
        expect(readSavedReceiptEventTs(receiptFrom(sync, '$edit'))).toBe(2400);
        replayReceipts(room, sync);
      }
      second.addEvent(message('$unread', 2500, second.id), false);
      expect(room.findEventById('$edit')).toBeUndefined();
      expect(getThreadUnread(second, READER)).toBe(true);

      const unthreaded = receiptEvent('$edit', ReceiptType.Read, { ts: 5000 });
      const advance = receiptEvent('$next', ReceiptType.Read, { thread_id: second.id, ts: 5100 });
      const events =
        order === 'proof in batch'
          ? [unthreaded, proof, advance]
          : order === 'advance first'
            ? [advance, unthreaded]
            : [unthreaded, advance];
      const liveBoundaries: (number | undefined)[] = [];
      mx.on(RoomEvent.Receipt, (event) => {
        if (event.event === unthreaded) liveBoundaries.push(unthreadedReceiptReadTs(room, READER));
      });
      room.addEphemeralEvents(events.map((event) => new MatrixEvent(event)));
      sync.accumulate(syncBatch('next', [], events));

      expect(liveBoundaries).toEqual([2400]);
      expect(unthreadedReceiptReadTs(room, READER)).toBe(2400);
      expect(getThreadUnread(second, READER)).toBe(true);

      const reload = reloadReceipts(sync);
      expect(receiptFrom(reload, '$edit')).toEqual({ ts: 5000, [SAVED_RECEIPT_EVENT_TS_KEY]: 2400 });
      const warm = await connect(reload);
      warm.second.addEvent(message('$unread', 2500, warm.second.id), false);
      replayReceipts(warm.room, reload);
      expect(warm.room.findEventById('$edit')).toBeUndefined();
      expect(unthreadedReceiptReadTs(warm.room, READER)).toBe(2400);
      expect(getThreadUnread(warm.second, READER)).toBe(true);
    }
  );

  it.each(['advance first', 'unthreaded first', 'proof in batch'])(
    'keeps the off-timeline target timestamp through receipt replacement and replay (%s)',
    (order) => {
      const sync = new SyncAccumulator();
      const proof = receiptEvent('$edit', ReceiptType.Read, {
        thread_id: '$second',
        ts: 3000,
        [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: 2400,
      } as RawReceipt);
      const unthreaded = receiptEvent('$edit', ReceiptType.Read, { ts: 5000 });
      const advance = receiptEvent('$next', ReceiptType.Read, { thread_id: '$second', ts: 5100 });
      const crossType = receiptEvent('$edit', ReceiptType.ReadPrivate, {
        thread_id: '$second',
        ts: 5200,
      });
      const inBatch = order === 'proof in batch';
      if (!inBatch) sync.accumulate(syncBatch('saved', [], [proof]), true);
      const events = inBatch
        ? [unthreaded, proof, advance]
        : order === 'advance first'
          ? [advance, unthreaded, crossType]
          : [unthreaded, advance, crossType];
      sync.accumulate(syncBatch('next', [], events), inBatch);

      const expected = { ts: 5000, [SAVED_RECEIPT_EVENT_TS_KEY]: 2400 };
      expect(receiptFrom(sync, '$edit')).toEqual(expected);
      const { nextBatch, roomsData } = sync.getJSON(true);
      const reload = new SyncAccumulator();
      reload.accumulate(
        { next_batch: nextBatch, rooms: roomsData } as Parameters<SyncAccumulator['accumulate']>[0],
        true
      );
      expect(receiptFrom(reload, '$edit')).toEqual(expected);
      expect(receiptFrom(reload, '$next')).toEqual({ thread_id: '$second', ts: 5100 });
      if (!inBatch) {
        expect(readSavedReceiptEventTs(receiptFrom(reload, '$edit', ReceiptType.ReadPrivate))).toBe(
          2400
        );
      }
    }
  );

  it.each([undefined, '$first'])('does not borrow threaded proof from scope %s', (scope) => {
    const sync = new SyncAccumulator();
    const proof = {
      ts: 3000,
      ...(scope
        ? { thread_id: scope, [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: 2400 }
        : { [SAVED_RECEIPT_EVENT_TS_KEY]: 2400 }),
    };
    sync.accumulate(syncBatch('saved', [], [receiptEvent('$edit', ReceiptType.Read, proof)]), true);
    const other = { thread_id: '$second', ts: 5000 };
    sync.accumulate(syncBatch('next', [], [receiptEvent('$edit', ReceiptType.ReadPrivate, other)]));
    expect(receiptFrom(sync, '$edit', ReceiptType.ReadPrivate)).toEqual(other);
  });

  it('does not lend a wire timestamp to an unthreaded receipt in the same batch', async () => {
    const { room, second } = await connect(new SyncAccumulator());
    const events = [
      receiptEvent('$edit', ReceiptType.Read, { ts: 5000 }),
      receiptEvent('$edit', ReceiptType.Read, {
        thread_id: second.id,
        ts: 3000,
        [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: 2400,
      } as RawReceipt),
    ];
    room.addEphemeralEvents(events.map((event) => new MatrixEvent(event)));

    expect(unthreadedReceiptReadTs(room, READER)).toBe(5000);
  });

  it('ignores forged live stamps and legacy threaded stamps in the local database', async () => {
    const sync = new SyncAccumulator();
    const { room, second, receive } = await connect(sync);
    const forged = {
      ts: 5000,
      [SAVED_RECEIPT_EVENT_TS_KEY]: 9000,
      [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: 9000,
    };
    expect(receive('$foreign-edit', forged)).toEqual({ thread_id: second.id, ts: 5000 });
    const event = edit('$foreign-edit', 8000, '!foreign:example.org');
    room.addKnownEvent(event);
    expect(receiptFrom(sync, '$foreign-edit')).toEqual({ thread_id: second.id, ts: 5000 });
    const legacy = receiptEvent('$old', ReceiptType.Read, {
      ...forged,
      thread_id: second.id,
      [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: undefined,
    } as RawReceipt);
    sync.accumulate(syncBatch('old', [], [legacy]), true);
    trustSavedReceiptEvents([legacy]);
    room.addReceipt(new MatrixEvent(legacy));
    expect(receiptFrom(sync, '$old')).toEqual({ thread_id: second.id, ts: 5000 });
    expect(getThreadUnread(second, READER)).toBe(true);
  });

  it('captures the acknowledged target after a newer optimistic receipt send fails', async () => {
    const sync = new SyncAccumulator();
    const { room, second, mx, receive } = await connect(sync);
    receive('$acknowledged', { ts: 2500 });
    expect(readSavedReceiptEventTs(receiptFrom(sync, '$acknowledged'))).toBeUndefined();

    const send = vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(new Error('offline'));
    const optimistic = edit('$optimistic', 2600);
    await markThreadFinishAsRead(mx, second, optimistic, false);
    expect(send).toHaveBeenCalledOnce();
    expect(
      exactThreadReceiptState(room, READER, second.id, { knownEvents: [optimistic] }).readUpToTs
    ).toBe(2600);
    expect(receiptFrom(sync, '$optimistic')).toBeUndefined();

    room.addKnownEvent(edit('$acknowledged', 2400));
    expect(readSavedReceiptEventTs(receiptFrom(sync, '$acknowledged'))).toBe(2400);

    const saved = sync.getJSON(true);
    const reload = new SyncAccumulator();
    reload.accumulate(
      { next_batch: saved.nextBatch, rooms: saved.roomsData } as Parameters<
        SyncAccumulator['accumulate']
      >[0],
      true
    );
    const warm = await connect(reload);
    const events = reload.getJSON().roomsData.join[ROOM_ID]!.ephemeral.events;
    trustSavedReceiptEvents(events);
    warm.room.addEphemeralEvents(events.map((event) => new MatrixEvent(event)));
    expect(warm.room.findEventById('$acknowledged')).toBeUndefined();
    expect(getThreadUnread(warm.second, READER)).toBe(false);
  });

  it('saves outgoing detached evidence only for a matching receipt from sync', async () => {
    const sync = new SyncAccumulator();
    const { room, second, mx, receive } = await connect(sync);
    const send = vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(new Error('offline'));
    await markThreadFinishAsRead(mx, second, edit('$sent', 2400), true);
    expect(send).toHaveBeenCalledOnce();
    expect(room.findEventById('$sent')).toBeUndefined();
    expect(sync.getJSON().roomsData.join[ROOM_ID]).toBeUndefined();
    receive('$other', { ts: 6000 });
    expect(readSavedReceiptEventTs(receiptFrom(sync, '$other'))).toBeUndefined();
    // A public receipt does not acknowledge a failed private send. Sync later confirms the
    // actual private target (for example, after the response was lost on the way back).
    const confirmed = receiptEvent('$sent', ReceiptType.ReadPrivate, {
      thread_id: second.id,
      ts: 6100,
    });
    room.addReceipt(new MatrixEvent(confirmed));
    sync.accumulate(syncBatch('confirmed', [], [confirmed]));
    expect(receiptFrom(sync, '$sent', ReceiptType.ReadPrivate)).toMatchObject({
      [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: 2400,
    });
  });

  it('resets saved-timestamp trust even if a database accumulate throws', () => {
    const broken = new SyncAccumulator({ maxTimelineEntries: 40 });
    expect(() =>
      broken.accumulate(
        {
          next_batch: 'bad',
          rooms: { join: { [ROOM_ID]: null }, invite: {}, leave: {}, knock: {} },
        } as unknown as Parameters<SyncAccumulator['accumulate']>[0],
        true
      )
    ).toThrow();

    const live = new SyncAccumulator({ maxTimelineEntries: 40 });
    live.accumulate(
      syncBatch(
        's1',
        [],
        [
          receiptEvent('$unknown', ReceiptType.Read, {
            ts: 500,
            thread_id: 'main',
            [SAVED_RECEIPT_EVENT_TS_KEY]: 999999,
          } as RawReceipt),
        ]
      )
    );
    expect(readSavedReceiptEventTs(receiptFrom(live, '$unknown'))).toBeUndefined();
  });
});
