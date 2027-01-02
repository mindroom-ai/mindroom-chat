import { ClientEvent, Direction, MatrixEvent, RoomEvent, type Room } from 'matrix-js-sdk';
import { afterEach, expect, it } from 'vitest';
import { type CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { scanStandaloneThreadEntries } from './standaloneThreadEntries';
import { createCheckpointRoomReader } from './allThreadsCheckpointModel';
import { matchesThreadPeopleFilter } from '../../event-store/threads/threadPeopleFilter';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import { ORIGINAL_SENDER_KEY } from '../../matrix/protocol/originalSender';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { keepUnthreadedReceiptEvents } from '../../matrix/receiptReadTs';
import { clearThreadReceiptTargets } from '../../matrix/threadReceiptTargets';
import { createThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import { entrySearchText } from './allThreads.test.shared';
import {
  ME,
  WRITER,
  ROOM,
  root,
  setup,
  reply,
  listRoot,
  liveEntry,
  captureLive,
} from './test-utils/checkpointFixtures';

afterEach(() => clearThreadReceiptTargets(ME));

it('keeps known People and For Me when the server only rediscovers the latest reply', () => {
  const room = setup();
  const event = root();
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  const live = listRoot(room, event, reply('$reply', 300, 'Use the wooden planter'), 4);
  expect(matchesThreadPeopleFilter(live.threadRecord, [ME])).toBe(false);
  const warm = setup();
  const own = reply('$mine', 200, 'Use the wooden planter');
  own.event.sender = ME;
  const fromWarm = captureLive(warm, listRoot(warm, root(), own, 4));
  const merged = createCheckpointRoomReader(room, ME)(fromWarm, live, undefined);
  expect(matchesThreadPeopleFilter(merged.entry!.threadRecord, [ME])).toBe(true);
  expect(merged.entry).toMatchObject({ isInvolved: true, isForUser: true });
});

it.each(['$reply', '$finish'])('keeps %s read in Quiet across a partial replay', async (id) => {
  const warm = setup();
  const event = new MatrixEvent({ ...root().event, sender: ME });
  const cachedReply = reply('$reply', 300, 'Water the lavender');
  const edit = (editId: string, ts: number, done: boolean) =>
    reply(editId, ts, '* Water daily', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body: done ? 'Water daily' : 'Water twice daily' },
      ...(done && { 'io.mindroom.stream_status': 'completed' }),
    });
  if (id === '$finish')
    cachedReply.setUnsigned({ 'm.relations': { 'm.replace': edit(id, 350, true).event } });
  listRoot(warm, event, cachedReply);
  const receipt = (scope: { thread_id?: string } = {}, target = id) =>
    new MatrixEvent({
      room_id: ROOM,
      type: 'm.receipt',
      content: { [target]: { 'm.read': { [ME]: { ...scope, ts: 500 } } } },
    });
  warm.addReceipt(receipt({ thread_id: '$root' }));
  const now = 10 * 86400000;
  const reader = createThreadSignalsReader();
  const readEntry = liveEntry(warm, event);
  const fact = captureLive(warm, readEntry);
  expect(fact).toMatchObject({ replyId: '$reply', replyTs: id === '$finish' ? 350 : 300 });
  expect(fact.unreadReply).toBeUndefined();
  const group = (
    room: Room,
    entry: CrossRoomThreadIndexEntry,
    local?: Parameters<typeof reader.read>[4]
  ) => {
    const { sections, scopedTotalCount, orderedKeys } = filterAndSortMultiRoomThreads({
      entries: [entry],
      roomsById: new Map([[ROOM, { name: 'Garden' }]]),
      allowedRoomIds: new Set([ROOM]),
      filterState: createDefaultThreadFilterState(),
      snoozeNow: now,
      quietNow: now,
      hasMindroomAgents: true,
      groupSections: { laterSort: 'nextUp' },
      signalsOf: (entry) => reader.read(room, entry, ME, now, local),
    });
    return { sections, scopedTotalCount, orderedKeys };
  };
  const before = group(warm, readEntry);
  expect(before.sections.find(({ id }) => id === 'quiet')?.rootIds).toEqual([readEntry.key]);
  const cold = setup();
  const local = {
    root: new MatrixEvent(event.event),
    reply: new MatrixEvent(cachedReply.event),
  };
  const project = (saved = fact) => {
    const live = cold.getThread('$root') ? liveEntry(cold) : undefined;
    return createCheckpointRoomReader(cold, ME)(saved, live, local);
  };
  const expectQuiet = () => {
    const row = project();
    expect(row.entry?.isUnread).toBe(false);
    expect.soft(group(cold, row.entry!, row.local)).toEqual(before);
    return row;
  };
  expect(cold.getThread('$root')).toBeFalsy();
  expectQuiet();
  const replay = { addToState: false, fromCache: true };
  const title = reply('$title', 400, 'Garden', {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
  });
  if (id === '$finish') {
    // A standalone can advance the saved preview before the SDK discovers the thread.
    const early = setup();
    const retry = new MatrixEvent(cachedReply.event);
    retry.makeReplaced(edit('$retry', 420, true));
    const restored = { ...local, reply: retry };
    const offline = createCheckpointRoomReader(early, ME)(fact, undefined, restored);
    expect(offline.entry?.isUnread).toBe(true);
    expect(reader.read(early, offline.entry!, ME, now, offline.local).newCount).toBe(1);
    await early.addLiveEvents([new MatrixEvent({ ...root().event, sender: ME })], replay);
    const [standalone] = scanStandaloneThreadEntries(early, ME).entries;
    expect(early.getThread('$root')).toBeFalsy();
    const fresh = createCheckpointRoomReader(early, ME)(fact, standalone, restored);
    expect(fresh.next?.fact).toMatchObject({
      replyTs: 420,
      unreadReply: { eventId: '$reply', ts: 420 },
    });
    const stop = keepUnthreadedReceiptEvents(early.client);
    early.client.reEmitter.reEmit(early, [RoomEvent.Receipt]);
    try {
      await early.addLiveEvents([new MatrixEvent(title.event)], replay);
      const projectRetry = () =>
        createCheckpointRoomReader(early, ME)(fresh.next!.fact, liveEntry(early), restored);
      expect(projectRetry().entry?.isUnread).toBe(true);
      early.addReceipt(receipt({ thread_id: '$root' }, '$retry'));
      expect(projectRetry().entry?.isUnread).toBe(false);
    } finally {
      stop();
    }
  }
  await cold.addLiveEvents([title], replay);
  const thread = cold.getThread('$root')!;
  thread.timelineSet.getLiveTimeline().setPaginationToken('limited', Direction.Backward);
  expect(thread.findEventById('$reply')).toBeUndefined();
  expectQuiet();
  thread.initialEventsFetched = false;
  local.root.setUnsigned({
    'm.relations': {
      'm.thread': {
        count: 2,
        latest_event: title.event,
        'io.mindroom.latest_reply': cachedReply.event,
      },
    },
  });
  expectQuiet();
  if (id === '$finish') {
    expect(fact.replyEdit?.eventId).toBe('$finish');
    local.reply.makeReplaced(edit('$correction', 410, false));
    const corrected = expectQuiet().next!.fact;
    expect(corrected.replyEdit?.eventId).toBe('$correction');
    local.reply.makeReplaced(edit('$retry', 420, true));
    const fresh = project(corrected);
    for (const row of [fresh, project(fresh.next!.fact)]) {
      expect(row.entry?.isUnread).toBe(true);
      expect(reader.read(cold, row.entry!, ME, now, row.local).newCount).toBe(1);
    }
    cold.addReceipt(receipt({ thread_id: '$root' }, '$retry'));
    expect(project(corrected).entry?.isUnread).toBe(false);
    return;
  }
  const stop = keepUnthreadedReceiptEvents(cold.client);
  cold.client.reEmitter.reEmit(cold, [RoomEvent.Receipt]);
  try {
    cold.addReceipt(receipt({ thread_id: '$root' }));
    expectQuiet();
    const later = reply('$later', 450, 'What about thyme?', { 'm.mentions': { user_ids: [ME] } });
    await cold.addLiveEvents([later], replay);
    const signals = () => {
      const row = project();
      expect.soft(row.entry?.isUnread).toBe(true);
      return reader.read(cold, row.entry!, ME, now, row.local);
    };
    expect.soft(signals()).toMatchObject({ newCount: 1, mentionedMe: true });
    cold.addReceipt(receipt());
    expect(signals()).toMatchObject({ newCount: 1, mentionedMe: true });
  } finally {
    stop();
  }
});

const ownRoot = () => new MatrixEvent({ ...root().event, sender: ME });
const text = () => reply('$text', 200, 'Water the lavender');
const approval = () =>
  new MatrixEvent({
    ...reply('$approval', 300, '').event,
    type: MINDROOM_TOOL_APPROVAL_EVENT,
    content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
  });
const captureApproval = async (earlier: boolean, event = ownRoot()) => {
  const warm = setup();
  await warm.addLiveEvents([event, ...(earlier ? [text()] : []), approval()], {
    addToState: false,
    fromCache: true,
  });
  const live = liveEntry(warm);
  expect(live.isUnread).toBe(true);
  const fact = captureLive(warm, live);
  expect(fact.replyId).toBe(earlier ? '$text' : undefined);
  return fact;
};
const readThrough = (room: Room, ts: number) =>
  room.addReceipt(
    new MatrixEvent({
      room_id: ROOM,
      type: 'm.receipt',
      content: { [`$read${ts}`]: { 'm.read': { [ME]: { ts } } } },
    })
  );

it.each([false, true])(
  'keeps an unread approval until its receipt, with earlier text: %s',
  async (earlier) => {
    const fact = await captureApproval(earlier);
    const cold = setup();
    const unread = () => createCheckpointRoomReader(cold, ME)(fact).entry?.isUnread;
    expect.soft(unread()).toBe(true);
    readThrough(cold, 200);
    expect.soft(unread()).toBe(true);
    readThrough(cold, 300);
    expect(unread()).toBe(false);
  }
);

it.each([
  ['threaded', false],
  ['unthreaded', false],
  ['threaded', true],
  ['unthreaded', true],
] as const)('late %s receipt keeps newer approval unread (partial: %s)', async (scope, partial) => {
  const fact = await captureApproval(true);
  const cold = setup();
  const thread = partial ? cold.createThread('$root', ownRoot(), [], false) : undefined;
  thread?.timelineSet.getLiveTimeline().setPaginationToken('limited', Direction.Backward);
  const live = partial ? liveEntry(cold) : undefined;
  const local = { reply: text() };
  const project = () => createCheckpointRoomReader(cold, ME)(fact, live, local);
  const context = scope === 'threaded' ? { thread_id: '$root' } : {};
  const stop = keepUnthreadedReceiptEvents(cold.client);
  cold.client.reEmitter.reEmit(cold, [RoomEvent.Receipt]);
  const read = (id: string, ts: number) =>
    cold.addReceipt(
      new MatrixEvent({
        room_id: ROOM,
        type: 'm.receipt',
        content: { [id]: { 'm.read': { [ME]: { ...context, ts } } } },
      })
    );
  try {
    read('$text', 500);
    const projected = project();
    expect.soft(projected.entry?.isUnread).toBe(true);
    if (partial) expect.soft(projected.next?.fact.unreadReply).toEqual(fact.unreadReply);
    expect(!!cold.getThread('$root')).toBe(partial);
    expect(thread?.findEventById('$text')).toBeUndefined();
    expect(cold.findEventById('$text')).toBeUndefined();
    read('$approval', 600);
    if (scope === 'threaded') {
      expect(project().entry?.isUnread).toBe(true);
      cold.addKnownEvent(approval());
    }
    expect(project().entry?.isUnread).toBe(false);
  } finally {
    stop();
  }
});

it('keeps the approval boundary across a limited sync and a later edit to earlier text', async () => {
  const fact = await captureApproval(true);
  const partial = setup();
  const replay = text();
  await partial.addLiveEvents([ownRoot(), replay], { addToState: false, fromCache: true });
  partial
    .getThread('$root')!
    .getUnfilteredTimelineSet()
    .getLiveTimeline()
    .setPaginationToken('limited', Direction.Backward);
  const live = liveEntry(partial);
  expect(live.isUnread).toBe(true);
  const saved = createCheckpointRoomReader(partial, ME)(fact, live).next!.fact;

  readThrough(partial, 200);
  replay.makeReplaced(
    reply('$edit', 400, '* Water the thyme', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$text' },
      'm.new_content': { msgtype: 'm.text', body: 'Water the thyme' },
    })
  );
  const edited = liveEntry(partial);
  expect(edited.isUnread).toBe(false);
  expect(edited.threadRecord.presentation.latestReplyTs).toBe(400);
  const refreshed = createCheckpointRoomReader(partial, ME)(saved, edited);
  expect.soft(refreshed.entry?.isUnread).toBe(true);
  for (const row of [saved, refreshed.next!.fact]) {
    const cold = setup();
    readThrough(cold, 200);
    expect.soft(createCheckpointRoomReader(cold, ME)(row).entry?.isUnread).toBe(true);
    readThrough(cold, 300);
    expect(createCheckpointRoomReader(cold, ME)(row).entry?.isUnread).toBe(false);
  }
});

it.each([false, true])(
  'removes the approval badge after redaction, with already-read text: %s',
  async (earlier) => {
    const fact = await captureApproval(earlier);
    const cold = setup();
    readThrough(cold, 200);
    cold.redactedBundledEdits.add('$approval');
    expect(createCheckpointRoomReader(cold, ME)(fact).entry?.isUnread).toBe(false);
  }
);

it('keeps an unread root after approval redaction, but not a badge for a read reply', async () => {
  const fact = await captureApproval(false, root());
  const cold = setup();
  cold.redactedBundledEdits.add('$approval');
  expect(createCheckpointRoomReader(cold, ME)(fact).entry?.isUnread).toBe(true);
  readThrough(cold, 100);
  expect(createCheckpointRoomReader(cold, ME)(fact).entry?.isUnread).toBe(false);
});

it('keeps an independently unread reply when the approval is removed from the server count', async () => {
  const fact = await captureApproval(true);
  const room = setup();
  const live = listRoot(room, ownRoot(), text());
  const projection = createCheckpointRoomReader(room, ME)(fact, live);
  expect(projection.entry?.isUnread).toBe(true);
  const cold = setup();
  readThrough(cold, 200);
  expect(createCheckpointRoomReader(cold, ME)(projection.next!.fact).entry?.isUnread).toBe(false);
  readThrough(room, 200);
  const refreshed = createCheckpointRoomReader(room, ME)(fact, liveEntry(room));
  expect(refreshed.entry?.isUnread).toBe(false);
});

it.each([false, true])('follows a reply mention edited only in a listing (now %s)', async (now) => {
  const mentions = { 'm.mentions': { user_ids: [ME] } };
  const original = reply('$reply', 200, 'Lavender', now ? {} : mentions);
  const warm = setup();
  await warm.addLiveEvents([root(), original], { addToState: false, fromCache: true });
  const initial = captureLive(warm, liveEntry(warm));
  const reopen = createCheckpointRoomReader(setup(), ME);
  expect(reopen(initial).entry?.isForUser).toBe(!now);

  const edit = reply('$edit', 300, '* Rosemary', {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
    'm.new_content': { msgtype: 'm.text', body: 'Rosemary', ...(now && mentions) },
  });
  const updated = { ...original.event, unsigned: { 'm.relations': { 'm.replace': edit.event } } };
  const list = (fact: typeof initial, latest: MatrixEvent['event']) => {
    const room = setup();
    const listed = root();
    const bundle = {
      count: 1,
      latest_event: original.event,
      [now ? 'io.mindroom.latest_reply' : 'latest_event']: latest,
    };
    listed.setUnsigned({ 'm.relations': { 'm.thread': bundle } });
    room.processListedThreadRoots([listed], true, [listed.event]);
    expect(room.getThread('$root')!.findEventById('$reply')).toBeUndefined();
    return createCheckpointRoomReader(room, ME)(fact, liveEntry(room, listed));
  };
  const fresh = list(initial, updated);
  const saved = fresh.next!.fact;
  const replay = createCheckpointRoomReader(warm, ME)(saved, liveEntry(warm));
  for (const row of [fresh, reopen(saved), list(saved, original.event), replay]) {
    expect(row.entry?.threadRecord.presentation.latestReplyPreviewText).toBe('Rosemary');
    expect.soft(row.entry).toMatchObject({ isInvolved: now, isForUser: now });
  }
});

it.each([false, true])(
  'follows a detached reply mention edited only in sync (now %s)',
  async (now) => {
    const mentions = { 'm.mentions': { user_ids: [ME] } };
    const original = reply('$reply', 200, 'Lavender', now ? {} : mentions);
    const warm = setup();
    await warm.addLiveEvents([root(), original], { addToState: false, fromCache: true });
    const initial = captureLive(warm, liveEntry(warm));
    const room = setup();
    await room.addLiveEvents([root()], { addToState: false, fromCache: true });
    const local = { reply: new MatrixEvent(original.event) };
    const project = () => createCheckpointRoomReader(room, ME)(initial, liveEntry(room), local);
    expect(project().entry?.isForUser).toBe(!now);
    const edit = reply('$edit', 300, '* Rosemary', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body: 'Rosemary', ...(now && mentions) },
    });
    const stop = keepSyncedEdits(room.client);
    try {
      await room.addLiveEvents([edit], { addToState: false });
      room.client.emit(ClientEvent.Event, edit);
      const fresh = project();
      expect(room.findEventById('$reply')).toBeFalsy();
      expect(local.reply.replacingEvent()).toBeFalsy();
      const saved = fresh.next!.fact;
      expect(saved.replyEdit?.eventId).toBe('$edit');
      expect.soft(saved.presentation?.replyParticipation?.eventId).toBe(now ? '$reply' : undefined);
      for (const row of [fresh, createCheckpointRoomReader(setup(), ME)(saved)]) {
        expect(row.entry?.threadRecord.presentation.latestReplyPreviewText).toBe('Rosemary');
        expect(entrySearchText(row.entry!)).toContain('rosemary');
        expect.soft(row.entry).toMatchObject({ isInvolved: now, isForUser: now });
      }
    } finally {
      stop();
    }
  }
);

it('drops a standalone mention when a readable root edit removes it', () => {
  const room = setup();
  const original = root();
  original.event.content!['m.mentions'] = { user_ids: [ME] };
  room.getUnfilteredTimelineSet().addLiveEvent(original, { addToState: false });
  const build = () => liveEntry(room);
  const warm = build();
  expect(warm.isInvolved).toBe(true);
  const fact = captureLive(room, warm);
  original.makeReplaced(
    new MatrixEvent({
      ...original.event,
      event_id: '$edit',
      origin_server_ts: 200,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
        'm.new_content': root().getContent(),
      },
    })
  );
  const live = build();
  expect(live.isForUser).toBe(false);
  expect(createCheckpointRoomReader(room, ME)(fact, live, undefined).entry).toMatchObject({
    isInvolved: false,
    isForUser: false,
  });
});

it('keeps a trusted relay ahead of a later untrusted claim on cold reopen', async () => {
  const room = setup();
  const local = reply('$local', 200, 'Garden plan', { [ORIGINAL_SENDER_KEY]: ME });
  local.event.sender = '@mindroom_code:example.org';
  const remote = reply('$remote', 300, 'New plan', { [ORIGINAL_SENDER_KEY]: ME });
  remote.event.sender = '@mindroom_helper:example.net';
  await room.addLiveEvents([root(), local, remote], { addToState: false });
  const live = liveEntry(room);
  expect(live.isForUser).toBe(true);
  const fact = captureLive(room, live);
  expect(fact.presentation?.replyParticipation?.eventId).toBe('$local');
  expect(createCheckpointRoomReader(setup(), ME)(fact).entry?.isForUser).toBe(true);
});

it('drops a cached relay attribution when its sender is no longer trusted', () => {
  const room = setup();
  const event = root();
  event.event.content![ORIGINAL_SENDER_KEY] = ME;
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  const untrusted = captureLive(room, liveEntry(room, event));
  setKnownMindroomAgents(ME, new Set([WRITER]));
  try {
    const warm = liveEntry(room, event);
    expect(warm.isForUser).toBe(true);
    const fact = captureLive(room, warm);
    const cold = setup();
    expect(untrusted.presentation?.originalSenderIsViewer).toBe(true);
    expect(createCheckpointRoomReader(cold, ME)(untrusted).entry?.isForUser).toBe(true);
    expect(createCheckpointRoomReader(cold, ME)(fact, undefined, undefined).entry?.isForUser).toBe(
      true
    );
    setKnownMindroomAgents(ME, new Set());
    expect(createCheckpointRoomReader(cold, ME)(fact, undefined, undefined).entry?.isForUser).toBe(
      false
    );
  } finally {
    setKnownMindroomAgents(ME, new Set());
  }
});
