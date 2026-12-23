// @vitest-environment jsdom
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  ReceiptType,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { SyncAccumulator, type ISyncResponse } from 'matrix-js-sdk/lib/sync-accumulator';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { adoptCachedThreadRoot } from '../../event-store/sdk/cachedThreadRoots';
import { getThreadUnread } from '../../event-store/threads/roomThreadList';
import {
  exactThreadReceiptState,
  keepUnthreadedReceiptEvents,
  unthreadedReceiptReadTs,
} from '../receiptReadTs';
import { clearThreadReceiptTargets, getThreadReceiptTargetTs } from '../threadReceiptTargets';
import { markThreadFinishAsRead } from '../../notifications/readReceipts';
import {
  keepEveryReceiptInSavedSync,
  readSavedReceiptEventTs,
  SAVED_RECEIPT_EVENT_TS_KEY,
} from './savedSyncReceipts';
import { getSyncedEdit, keepSyncedEdits } from './syncedEdits';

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
    clearThreadReceiptTargets(READER);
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
    mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
    onTestFinished(keepUnthreadedReceiptEvents(mx));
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

  const replayReceipts = (room: Room, sync: SyncAccumulator) => {
    const events = sync.getJSON().roomsData.join[ROOM_ID]!.ephemeral.events;
    room.addEphemeralEvents(events.map((event) => new MatrixEvent(event)));
  };

  const reloadReceipts = (sync: SyncAccumulator) => {
    // Restart the in-memory cache too, so replay needs the browser's persisted facts.
    const key = `mindroom.threadReceiptTargets:${encodeURIComponent(READER)}`;
    const facts = localStorage.getItem(key);
    clearThreadReceiptTargets(READER);
    if (facts !== null) localStorage.setItem(key, facts);
    const { nextBatch, roomsData } = sync.getJSON(true);
    const reload = new SyncAccumulator();
    reload.accumulate({ next_batch: nextBatch, rooms: roomsData } as ISyncResponse, true);
    return reload;
  };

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
    expect(getThreadReceiptTargetTs(READER, ROOM_ID, second.id, '$edit')).toBeUndefined();

    room.addKnownEvent(target);
    expect(getThreadReceiptTargetTs(READER, ROOM_ID, second.id, '$edit')).toBe(2400);
    target.makeRedacted(
      new MatrixEvent({ type: 'm.room.redaction', event_id: '$redaction', redacts: '$edit' }),
      room
    );
    expect(target.isRedacted()).toBe(true);
    receive('$edit', { ts: 5100 }, ReceiptType.ReadPrivate);
    receive('$other', { ts: 5200 });
    expect(getThreadUnread(second, READER)).toBe(false);
    room.forgetKnownEvent('$edit');

    const reload = reloadReceipts(sync);
    const warm = await connect(reload);
    replayReceipts(warm.room, reload);
    expect(warm.room.findEventById('$edit')).toBeUndefined();
    expect(getThreadUnread(warm.second, READER)).toBe(false);
    // Loaded evidence takes precedence over the saved proof.
    const loaded = edit('$edit', 2500);
    expect(
      exactThreadReceiptState(warm.room, READER, warm.second.id, { knownEvents: [loaded] })
        .readUpToTs
    ).toBe(2500);
  });

  it.each(['threaded only', 'also unthreaded', 'separately synced finish'])(
    'keeps live and replayed receipt proof after cached root adoption (%s)',
    async (mode) => {
      const sync = new SyncAccumulator();
      const rootId = '$cached-root';
      const targetId = '$cached-edit';
      const unthreaded = mode === 'also unthreaded';
      const retainedFinish = mode === 'separately synced finish';
      const events = [receiptEvent(targetId, ReceiptType.Read, { ts: 5000, thread_id: rootId })];
      if (unthreaded) events.push(receiptEvent(targetId, ReceiptType.ReadPrivate, { ts: 5100 }));
      sync.accumulate(syncBatch('saved', [], events), true);
      const restore = async (saved: SyncAccumulator) => {
        const { room } = await connect(saved);
        if (retainedFinish) onTestFinished(keepSyncedEdits(room.client));
        const tail = message('$tail', unthreaded ? 2500 : 2300, rootId);
        const thread = room.createThread(rootId, undefined, [tail], false);
        await vi.waitFor(() => expect(thread.replyToEvent?.getId()).toBe('$tail'));
        replayReceipts(room, saved);
        return { room, thread };
      };
      const { room, thread } = await restore(sync);
      expect(thread.rootEvent).toBeUndefined();
      expect(getThreadUnread(thread, READER)).toBe(!unthreaded);
      expect(getThreadReceiptTargetTs(READER, ROOM_ID, rootId, targetId)).toBeUndefined();

      const parent = message('$cached-parent', 2200, rootId);
      const target = edit(targetId, 2400);
      target.event.content!['m.relates_to'] = { rel_type: 'm.replace', event_id: '$cached-parent' };
      if (retainedFinish) {
        target.event.content!['m.new_content'] = {
          msgtype: 'm.text',
          body: 'Finished',
          'io.mindroom.stream_status': 'completed',
        };
        room.client.emit(ClientEvent.Event, target);
        const correction = edit('$cached-later-edit', 2450);
        correction.event.content!['m.relates_to'] = {
          rel_type: 'm.replace',
          event_id: '$cached-parent',
        };
        room.client.emit(ClientEvent.Event, correction);
        expect(getSyncedEdit('$cached-parent')).toBe(correction);
        expect(exactThreadReceiptState(room, READER, rootId).readUpToTs).toBeUndefined();
      } else {
        parent.event.unsigned = { 'm.relations': { 'm.replace': target.event } };
      }
      const root = message(rootId, 2100);
      root.event.unsigned = {
        'm.relations': { 'm.thread': { count: 2, latest_event: parent.event } },
      };
      adoptCachedThreadRoot(room, root);
      expect(thread.rootEvent).toBe(root);
      expect(room.findEventById(targetId)).toBeUndefined();
      expect(getThreadReceiptTargetTs(READER, ROOM_ID, rootId, targetId)).toBe(2400);
      expect(exactThreadReceiptState(room, READER, rootId).readUpToTs).toBe(2400);
      expect(getThreadUnread(thread, READER)).toBe(unthreaded);
      if (unthreaded) {
        expect(unthreadedReceiptReadTs(room, READER)).toBe(2400);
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
    const { room, second, receive } = await connect(sync);
    room.addKnownEvent(edit('$edit', 2400));
    receive('$edit', { ts: 3000 });
    room.forgetKnownEvent('$edit');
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
        vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(new Error('offline'));
        await markThreadFinishAsRead(mx, second, target, false);
      } else {
        const initial = await connect(sync);
        initial.room.addKnownEvent(target);
        initial.receive('$edit', { ts: 3000 });
        expect(getThreadReceiptTargetTs(READER, ROOM_ID, second.id, '$edit')).toBe(2400);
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
      expect(receiptFrom(reload, '$edit')).toEqual({ ts: 5000 });
      const warm = await connect(reload);
      warm.second.addEvent(message('$unread', 2500, warm.second.id), false);
      replayReceipts(warm.room, reload);
      expect(warm.room.findEventById('$edit')).toBeUndefined();
      expect(unthreadedReceiptReadTs(warm.room, READER)).toBe(2400);
      expect(getThreadUnread(warm.second, READER)).toBe(true);
    }
  );

  it('does not prove thread ownership from a legacy saved timestamp or foreign event', async () => {
    const sync = new SyncAccumulator();
    const thread_id = '$second';
    sync.accumulate(
      syncBatch(
        'saved',
        [],
        [
          receiptEvent('$edit', ReceiptType.Read, {
            ts: 5000,
            thread_id,
            [SAVED_RECEIPT_EVENT_TS_KEY]: 9000,
          } as RawReceipt),
        ]
      ),
      true
    );
    const { room, second } = await connect(sync);
    replayReceipts(room, sync);
    expect(exactThreadReceiptState(room, READER, thread_id).readUpToTs).toBeUndefined();
    room.addKnownEvent(edit('$edit', 8000, '!foreign:example.org'));
    expect(getThreadReceiptTargetTs(READER, ROOM_ID, thread_id, '$edit')).toBeUndefined();
    expect(getThreadUnread(second, READER)).toBe(true);
  });

  it('captures the acknowledged target after a newer optimistic receipt send fails', async () => {
    const sync = new SyncAccumulator();
    const { room, second, mx, receive } = await connect(sync);
    receive('$acknowledged', { ts: 2500 });
    expect(getThreadReceiptTargetTs(READER, ROOM_ID, second.id, '$acknowledged')).toBeUndefined();

    const send = vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(new Error('offline'));
    const optimistic = edit('$optimistic', 2600);
    await markThreadFinishAsRead(mx, second, optimistic, false);
    expect(send).toHaveBeenCalledOnce();
    const readUpTo = () =>
      exactThreadReceiptState(room, READER, second.id, { knownEvents: [optimistic] }).readUpToTs;
    expect(readUpTo()).toBeUndefined();
    expect(receiptFrom(sync, '$optimistic')).toBeUndefined();

    room.addKnownEvent(edit('$acknowledged', 2400));
    expect(getThreadReceiptTargetTs(READER, ROOM_ID, second.id, '$acknowledged')).toBe(2400);
    expect(readUpTo()).toBe(2400);

    const reload = reloadReceipts(sync);
    const warm = await connect(reload);
    replayReceipts(warm.room, reload);
    expect(warm.room.findEventById('$acknowledged')).toBeUndefined();
    expect(getThreadUnread(warm.second, READER)).toBe(false);
  });

  it('does not read through a cached outgoing target without a matching receipt', async () => {
    const sync = new SyncAccumulator();
    const { room, second, mx, receive } = await connect(sync);
    const send = vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(new Error('offline'));
    await markThreadFinishAsRead(mx, second, edit('$sent', 2400), true);
    expect(send).toHaveBeenCalledOnce();
    expect(room.findEventById('$sent')).toBeUndefined();
    expect(getThreadReceiptTargetTs(READER, ROOM_ID, second.id, '$sent')).toBe(2400);
    expect(sync.getJSON().roomsData.join[ROOM_ID]).toBeUndefined();
    receive('$other', { ts: 6000 });
    const reload = reloadReceipts(sync);
    const warm = await connect(reload);
    replayReceipts(warm.room, reload);
    const read = () => exactThreadReceiptState(warm.room, READER, second.id).readUpToTs;
    expect(read()).toBeUndefined();
    warm.receive('$sent', { ts: 6100 }, ReceiptType.ReadPrivate);
    expect(read()).toBe(2400);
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
