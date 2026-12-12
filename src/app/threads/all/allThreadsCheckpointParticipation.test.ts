import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { type CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { createCheckpointRoomReader } from './allThreadsCheckpointModel';
import { matchesThreadPeopleFilter } from '../../event-store/threads/threadPeopleFilter';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../../matrix/protocol/toolApproval';
import { ORIGINAL_SENDER_KEY } from '../../matrix/protocol/originalSender';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { createThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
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

it('keeps a read old reply in Quiet when reopening without an SDK thread', () => {
  const warm = setup();
  const event = new MatrixEvent({ ...root().event, sender: ME });
  const cachedReply = reply('$reply', 300, 'Water the lavender');
  const live = listRoot(warm, event, cachedReply);
  warm.addReceipt(
    new MatrixEvent({
      room_id: ROOM,
      type: 'm.receipt',
      content: { $reply: { 'm.read': { [ME]: { thread_id: '$root', ts: 300 } } } },
    })
  );
  const now = 10 * 86400000;
  const reader = createThreadSignalsReader();
  // The indexed entry has already observed the read receipt.
  const readEntry = {
    ...live,
    isUnread: false,
    threadRecord: {
      ...live.threadRecord,
      status: { ...live.threadRecord.status, isUnread: false },
    },
  };
  const fact = captureLive(warm, readEntry);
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
      groupSections: true,
      signalsOf: (entry) => reader.read(room, entry, ME, now, local),
    });
    return { sections, scopedTotalCount, orderedKeys };
  };
  const before = group(warm, readEntry);
  expect(before.sections.find(({ id }) => id === 'quiet')?.rootIds).toEqual([live.key]);
  const cold = setup();
  const local = {
    root: new MatrixEvent(event.event),
    reply: reply('$reply', 300, 'Water the lavender'),
  };
  const entry = createCheckpointRoomReader(cold, ME)(fact, undefined, local).entry!;
  expect(cold.getThread('$root')).toBeFalsy();
  expect(group(cold, entry, local)).toEqual(before);
});

it.each([false, true])(
  'keeps an unread approval until its receipt, with earlier text: %s',
  async (earlier) => {
    const warm = setup();
    const event = new MatrixEvent({ ...root().event, sender: ME });
    const approval = new MatrixEvent({
      ...reply('$approval', 300, '').event,
      type: MINDROOM_TOOL_APPROVAL_EVENT,
      content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } },
    });
    const history = earlier ? [reply('$text', 200, 'Water the lavender')] : [];
    await warm.addLiveEvents([event, ...history, approval], { addToState: false, fromCache: true });
    const live = liveEntry(warm);
    expect(live.isUnread).toBe(true);
    const fact = captureLive(warm, live);
    expect(fact.replyId).toBe(earlier ? '$text' : undefined);
    const cold = setup();
    const unread = (row = fact) => createCheckpointRoomReader(cold, ME)(row).entry?.isUnread;
    if (!earlier) expect.soft(unread({ ...fact, unreadReplyTs: undefined })).toBe(true);
    expect.soft(unread()).toBe(true);
    const receipt = (ts: number) =>
      cold.addReceipt(
        new MatrixEvent({
          room_id: ROOM,
          type: 'm.receipt',
          content: { [`$read${ts}`]: { 'm.read': { [ME]: { ts } } } },
        })
      );
    receipt(200);
    expect.soft(unread()).toBe(true);
    receipt(300);
    expect(unread()).toBe(false);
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

it('drops a cached relay attribution when its sender is no longer trusted', () => {
  const room = setup();
  const event = root();
  event.event.content![ORIGINAL_SENDER_KEY] = ME;
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  setKnownMindroomAgents(ME, new Set([WRITER]));
  try {
    const warm = liveEntry(room, event);
    expect(warm.isForUser).toBe(true);
    const fact = captureLive(room, warm);
    const cold = setup();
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
