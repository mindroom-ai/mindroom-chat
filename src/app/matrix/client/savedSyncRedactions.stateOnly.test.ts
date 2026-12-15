import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  SyncState,
  type Room,
} from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { SyncApi } from 'matrix-js-sdk/lib/sync';
import { SyncAccumulator, type ISyncResponse } from 'matrix-js-sdk/lib/sync-accumulator';
import { expect, it, onTestFinished, vi } from 'vitest';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import { classifyThreadWorkflow } from '../../event-store/threads/threadWorkflow';
import { getPendingRoomSchedules } from '../../schedules/roomSchedules';
import slot from '../protocol/__fixtures__/schedule-slot.json';
import {
  MINDROOM_SCHEDULED_TASK_EVENT,
  SCHEDULED_TASK_EVENT_TYPES,
} from '../protocol/scheduledTaskContract';
import { keepUnthreadedReceiptEvents } from '../receiptReadTs';
import {
  keepEveryReceiptInSavedSync,
  SAVED_THREAD_RECEIPT_TARGET_TS_KEY,
} from './savedSyncReceipts';
import { keepRedactionsInSavedSync, REDACTION_SAVE_GAP_MS } from './savedSyncRedactions';

const ROOM = slot.room_id;
const ME = '@me:example.org';
const MOD = '@mod:elsewhere.org';
const OTHER = '@other:elsewhere.org';
const AUTHOR = slot.sender;
const AFTER = 'org.matrix.msc4222.state_after';
const ROOT = '$example-thread';

const raw = (event_id: string, type: string, content: object, sender = AUTHOR) => ({
  event_id,
  type,
  content,
  sender,
  origin_server_ts: 1,
});
const state = (id: string, type: string, state_key: string, content: object, sender?: string) => ({
  ...raw(id, type, content, sender),
  state_key,
});
const member = (user: string) =>
  state(`$join-${user}`, 'm.room.member', user, { membership: 'join' }, user);
const levels = { users: { [MOD]: 50 }, redact: 50 };
const baseState = [
  state('$create', 'm.room.create', '', { creator: AUTHOR, room_version: '10' }),
  ...[ME, AUTHOR, MOD, OTHER].map(member),
  state('$levels', 'm.room.power_levels', '', levels),
];
const legacy = state('$task', MINDROOM_SCHEDULED_TASK_EVENT, 'task', {
  status: 'pending',
  thread_id: ROOT,
});
const reusable = {
  ...slot,
  content: {
    ...slot.content,
    workflow: JSON.stringify({
      ...(JSON.parse(slot.content.workflow) as object),
      execute_at: null,
    }),
  },
};
const topic = state('$topic', 'm.room.topic', '', { topic: 'Private topic' });
const targets = [legacy, reusable, topic];
const message = (id = ROOT) => raw(id, 'm.room.message', { msgtype: 'm.text', body: 'Thread' });
const redact = (target: string, sender = ME, id = `$remove-${target}-${sender}`) => ({
  ...raw(id, 'm.room.redaction', { redacts: target }, sender),
  redacts: target,
});
const current = (room: Room, { type, state_key }: typeof topic) =>
  room.currentState.getStateEvents(type, state_key)!;
const pending = (room: Room) =>
  getPendingRoomSchedules(
    SCHEDULED_TASK_EVENT_TYPES.flatMap((type) => room.currentState.getStateEvents(type))
  );
const workflow = (room: Room) => {
  const scheduledTaskCount =
    getRoomThreadSchedules(room).statusMap.get(ROOT)?.scheduledTaskCount ?? 0;
  return classifyThreadWorkflow(
    { scheduledTaskCount, isResolved: false, isStreaming: false },
    Date.now()
  );
};

const syncFixture = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME, timelineSupport: true });
  const api = new SyncApi(
    mx,
    { lazyLoadMembers: true },
    { logger, canResetEntireTimeline: () => true }
  );
  const accumulator = new SyncAccumulator({ maxTimelineEntries: 40 });
  Object.assign(mx.store, { backend: { syncAccumulator: accumulator } });
  const wantsSave = vi.spyOn(mx.store, 'wantsSave');
  const snapshot = () => structuredClone(accumulator.getJSON(true));
  let saved = snapshot();
  const save = vi.spyOn(mx.store, 'save').mockImplementation(() => {
    saved = snapshot();
    return Promise.resolve();
  });
  let batch = 0;
  const sync = async (
    events: object[],
    stateEvents: object[] = [],
    {
      section = AFTER,
      limited = false,
      beforeAccumulate,
      ephemeral = [],
    }: {
      section?: 'state' | typeof AFTER;
      limited?: boolean;
      beforeAccumulate?: () => Promise<void>;
      ephemeral?: object[];
    } = {}
  ) => {
    const next_batch = `batch-${++batch}`;
    const join = {
      [section]: { events: stateEvents },
      timeline: { events, limited, prev_batch: next_batch },
      ephemeral: { events: ephemeral },
    };
    const data = structuredClone({
      next_batch,
      rooms: { join: { [ROOM]: join } },
    }) as unknown as ISyncResponse;
    mx.store.setSyncToken(next_batch);
    await api['processSyncResponse']({ catchingUp: false, nextSyncToken: next_batch }, data);
    await beforeAccumulate?.();
    accumulator.accumulate(data);
    mx.emit(ClientEvent.Sync, SyncState.Syncing, null);
    if (mx.store.wantsSave()) await mx.store.save();
    return mx.getRoom(ROOM)!;
  };
  const reload = async (data: typeof saved) => {
    accumulator.accumulate(
      structuredClone({
        next_batch: data.nextBatch,
        rooms: data.roomsData,
        account_data: { events: data.accountData },
      }),
      true
    );
    await api['syncFromCache'](structuredClone(data), performance.now());
    return mx.getRoom(ROOM)!;
  };
  return { mx, sync, save, wantsSave, reload, saved: () => saved };
};

it.each(['during sync', 'outside sync'] as const)(
  'saves a late receipt proof against the complete batch when discovered %s',
  async (when) => {
    keepEveryReceiptInSavedSync();
    const { mx, sync, save, wantsSave, saved } = syncFixture();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    onTestFinished(() => clock.mockRestore());
    onTestFinished(keepUnthreadedReceiptEvents(mx));
    onTestFinished(keepRedactionsInSavedSync(mx));
    wantsSave.mockImplementation(() => save.mock.calls.length === 0);
    const receipt = {
      type: 'm.receipt',
      content: { $target: { 'm.read': { [ME]: { ts: 50, thread_id: ROOT } } } },
    };
    const room = await sync([message()], baseState, { ephemeral: [receipt] });
    expect(saved().nextBatch).toBe('batch-1');
    expect(saved().roomsData.join[ROOM]?.ephemeral.events).toEqual([{ ...receipt, room_id: ROOM }]);
    save.mockClear();
    clock.mockReturnValue(now + 5 * 60 * 1000 + 1);
    const target = raw('$target', 'm.room.message', {
      msgtype: 'm.text',
      body: 'Thread reply',
      'm.relates_to': { rel_type: 'm.thread', event_id: ROOT },
    });
    if (when === 'during sync') {
      await sync([target]);
      expect(save).toHaveBeenCalledExactlyOnceWith();
      expect(saved().nextBatch).toBe('batch-2');
    } else {
      room.addKnownEvent(new MatrixEvent({ ...target, room_id: ROOM }));
      expect(save).toHaveBeenCalledExactlyOnceWith(true);
      expect(saved().nextBatch).toBe('batch-1');
    }
    expect(saved().roomsData.join[ROOM]?.ephemeral.events[0]?.content).toEqual({
      $target: {
        'm.read': { [ME]: { ts: 50, thread_id: ROOT, [SAVED_THREAD_RECEIPT_TARGET_TS_KEY]: 1 } },
      },
    });
  }
);

it.each(['state', AFTER] as const)(
  'redacts state-only schedules and topic from %s',
  async (section) => {
    const { sync } = syncFixture();
    const room = await sync([message()], [...baseState, ...targets], { section });
    expect(pending(room)).toHaveLength(2);
    expect(workflow(room)).toBe('later');
    const observed = vi.fn();
    const ids = targets.map(({ event_id }) => event_id);
    for (const target of targets) {
      expect(room.findEventById(target.event_id)).toBeUndefined();
      current(room, target).on(MatrixEventEvent.BeforeRedaction, (event) =>
        observed('before', event.getId())
      );
    }
    room.on(RoomStateEvent.Events, (event, state) => {
      if (state === room.currentState && ids.includes(event.getId() ?? ''))
        observed('state', event.getId());
    });
    room.on(RoomEvent.Redaction, (event) => observed('room', event.getAssociatedId()));

    await sync(
      ids.map((id) => redact(id)),
      [member(ME)],
      { section, limited: section === AFTER }
    );

    if (section === AFTER) expect(room.findEventById(ROOT)).toBeUndefined();
    expect(pending(room)).toHaveLength(0);
    expect(workflow(room)).toBe('needsYou');
    expect(current(room, topic).isRedacted()).toBe(true);
    expect(observed.mock.calls).toEqual(
      ids.flatMap((id) => [
        ['before', id],
        ['state', id],
        ['room', id],
      ])
    );
  }
);

const prev = (event: object, prev_content: object) => ({ ...event, unsigned: { prev_content } });
const promoted = prev(
  state('$promote', 'm.room.power_levels', '', {
    ...levels,
    users: { ...levels.users, [OTHER]: 50 },
  }),
  levels
);
const leave = prev(state('$leave', 'm.room.member', MOD, { membership: 'leave' }, MOD), {
  membership: 'join',
});

it.each([
  ['unprivileged cross-server member', OTHER, false, []],
  ['redaction before promotion', OTHER, false, [promoted]],
  ['moderator', MOD, true, []],
  ['redaction before leaving', MOD, true, [leave]],
] as const)(
  'checks state-only redaction authorization at batch time: %s',
  async (_case, sender, accepted, changes) => {
    const { sync } = syncFixture();
    const room = await sync([message()], [...baseState, topic]);
    const r = redact(topic.event_id, sender);
    await sync([r, ...changes], [...changes]);
    expect(current(room, topic).isRedacted()).toBe(accepted);
    const held = room.findEventById(r.event_id)!;
    expect(held.event.redacts).toBe(accepted ? topic.event_id : undefined);
    expect(held.getContent()).toEqual(accepted ? r.content : {});
    if (accepted) {
      const duplicate = redact(topic.event_id, OTHER, '$duplicate');
      await sync([duplicate]);
      expect(room.findEventById(duplicate.event_id)?.getAssociatedId()).toBe(topic.event_id);
    }
  }
);

it('does not redact state-only targets from history or superseded generations', async () => {
  const { sync } = syncFixture();
  const room = await sync([message()], [...baseState, reusable]);
  const r = redact(reusable.event_id, OTHER);
  const redactions = vi.fn();
  room.on(RoomEvent.Redaction, redactions);
  room.processThreadedEvents([new MatrixEvent({ ...r, room_id: ROOM })], false);
  expect(current(room, reusable).isRedacted()).toBe(false);

  const next = { ...reusable, event_id: '$next-slot' };
  await sync([], [next]);
  const observedState = vi.fn();
  room.on(RoomStateEvent.Events, observedState);
  await sync([redact(reusable.event_id)]);
  expect(current(room, reusable).getId()).toBe(next.event_id);
  expect(pending(room)).toHaveLength(1);
  expect(redactions).not.toHaveBeenCalled();
  expect(observedState).not.toHaveBeenCalled();
  room.currentState.events.get(reusable.type)!.delete(reusable.state_key);
  expect(room.currentState.getStateEventById(next.event_id)).toBeUndefined();
});

const saveRedactions = (...args: Parameters<typeof keepRedactionsInSavedSync>) => {
  vi.useFakeTimers();
  const stop = keepRedactionsInSavedSync(...args);
  onTestFinished(() => {
    stop();
    vi.useRealTimers();
  });
};

it('keeps a pending legacy schedule after replay of its settled slot with a blank creator', async () => {
  // Backend migrated_slot_id('!example:example.org', 'task').
  const invalid = state('$settled-slot', slot.type, 'v1:rFeq2vY6Tv-3aoqt', {
    ...slot.content,
    task_id: 's1_rFeq2vY6Tv-3aoqt_wU0_KkyagLAcVXRD',
    legacy_id: 'task',
    status: 'cancelled',
    workflow: JSON.stringify({
      ...(JSON.parse(slot.content.workflow) as object),
      created_by: ' \t\n ',
    }),
  });
  const live = syncFixture();
  saveRedactions(live.mx);
  live.wantsSave.mockReturnValue(true);
  await live.sync([message()], [...baseState, legacy, invalid]);

  const reloaded = await syncFixture().reload(live.saved());
  expect(current(reloaded, invalid).getId()).toBe(invalid.event_id);
  expect(pending(reloaded).map((task) => task.taskId)).toEqual(['task']);
  expect(workflow(reloaded)).toBe('later');
});

it.each(['after restart', 'same-batch state_after'] as const)(
  'saves SDK-redacted state %s after redactions leave the timeline',
  async (kind) => {
    const initial = syncFixture();
    initial.wantsSave.mockReturnValue(true);
    await initial.sync([message()], [...baseState, ...targets]);
    const live = syncFixture();
    const room = await live.reload(initial.saved());
    let moving = true;
    saveRedactions(live.mx, () => moving);
    expect(pending(room)).toHaveLength(2);
    const copies = kind === 'same-batch state_after' ? targets : [];
    const stateCopies: MatrixEvent[] = [];
    room.on(RoomStateEvent.Events, (event, state) => {
      if (state === room.currentState && event.getId() === topic.event_id && !event.isRedacted())
        stateCopies.push(event);
    });
    const redactions = targets.map(({ event_id }) => redact(event_id));
    // Queue a save whose motion deferral ends while the next batch is still being accumulated.
    live.wantsSave.mockReturnValue(false);
    await live.sync([state('$name', 'm.room.name', '', { name: 'Room' })], [], {
      section: 'state',
    });
    moving = false;
    live.wantsSave.mockReturnValue(true);
    await live.sync([...structuredClone(copies), ...redactions], copies, {
      beforeAccumulate: async () => {
        await vi.advanceTimersByTimeAsync(500);
        expect(live.save).toHaveBeenCalledOnce();
      },
    });
    expect(pending(room)).toHaveLength(0);
    if (copies.length) {
      const held = room.findEventById(topic.event_id);
      expect(stateCopies).toHaveLength(1);
      expect(stateCopies[0]).not.toBe(held);
      expect(stateCopies[0]?.isRedacted()).toBe(false);
      expect(current(room, topic)).toBe(held);
      expect(room.currentState.getStateEventById(topic.event_id)).toBe(held);
    }

    await live.sync(Array.from({ length: 40 }, (_, index) => message(`$later-${index}`)));
    const saved = live.saved();
    expect(saved.roomsData.join[ROOM]?.timeline.events.map((e) => e.type)).not.toContain(
      'm.room.redaction'
    );
    const reloaded = await syncFixture().reload(saved);
    expect(pending(reloaded)).toHaveLength(0);
    const kept = current(reloaded, topic);
    expect(kept.event).toEqual(current(room, topic).event);
    expect(kept.getContent()).toEqual({});
    expect(kept.getRedactionEvent()).toMatchObject({ redacts: topic.event_id });
  }
);

it.each(['initial sync', 'cached replay'] as const)(
  'saves current-state redactions applied before room registration during %s',
  async (source) => {
    const live = syncFixture();
    saveRedactions(live.mx);
    live.wantsSave.mockReturnValue(true);
    const redaction = redact(topic.event_id);
    let room: Room;
    if (source === 'initial sync') {
      // Redacting the timeline copy does not change the raw state_after copy.
      room = await live.sync([structuredClone(topic), redaction], [...baseState, topic]);
    } else {
      // Replay a cache that still has the original state-only event and a timeline redaction.
      const initial = syncFixture();
      initial.wantsSave.mockReturnValue(true);
      await initial.sync([message()], [...baseState, topic]);
      const cached = initial.saved();
      cached.roomsData.join[ROOM]!.timeline.events.push(redaction);
      room = await live.reload(cached);
    }
    expect(current(room, topic).isRedacted()).toBe(true);

    await live.sync(Array.from({ length: 40 }, (_, index) => message(`$later-${index}`)));
    const saved = live.saved();
    expect(saved.roomsData.join[ROOM]?.timeline.events.map((event) => event.type)).not.toContain(
      'm.room.redaction'
    );
    const reloaded = await syncFixture().reload(saved);
    expect(current(reloaded, topic).event).toEqual(current(room, topic).event);
  }
);

it('keeps a new slot occupant synced between the redaction and its deferred save', async () => {
  const { mx, sync, wantsSave, saved } = syncFixture();
  saveRedactions(mx);
  wantsSave.mockReturnValue(true);
  await sync([message()], [...baseState, reusable, topic]);
  wantsSave.mockReturnValue(false);
  await sync([redact(reusable.event_id), redact(topic.event_id)]);
  const next = { ...reusable, event_id: '$next-slot' };
  await sync([], [next]);
  await vi.advanceTimersByTimeAsync(REDACTION_SAVE_GAP_MS);
  const snapshot = saved().roomsData.join[ROOM]?.[AFTER]?.events;
  expect(snapshot?.find((e) => e.type === reusable.type)).toMatchObject(next);
  expect(snapshot?.find((e) => e.type === topic.type)?.content).toEqual({});
});
