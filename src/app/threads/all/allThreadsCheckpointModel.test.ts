import { EventStatus, MatrixEvent, RoomEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  createCheckpointRoomReader,
  createThreadDiscoveryReader,
  savedThreadMatchesListing,
} from './allThreadsCheckpointModel';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { trackPendingThreadEvent } from '../../event-store/cache/pendingThreadEvents';
import { matchesThreadPeopleFilter } from '../../event-store/threads/threadPeopleFilter';
import { resolveThreadPresentationSnapshot } from '../../event-store/threads/threadPresentation';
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
  saved,
} from './test-utils/checkpointFixtures';

const enableServerThreadList = () => {
  const { hasServerSideListSupport, hasServerSideSupport } = Thread;
  Thread.hasServerSideListSupport = Thread.hasServerSideSupport = FeatureSupport.Stable;
  return () => Object.assign(Thread, { hasServerSideListSupport, hasServerSideSupport });
};
const setWriterName = (room: ReturnType<typeof setup>, displayname: string) =>
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...root().event,
      type: 'm.room.member',
      state_key: WRITER,
      content: { membership: 'join', displayname },
    }),
  ]);

it('matches detached listing evidence, but not missing text, waiting or unread rows', () => {
  const room = setup();
  const event = root();
  const answer = reply('$answer', 200, 'Use compost');
  const summary = {
    count: 1,
    latest_event: {
      ...answer.event,
      event_id: '$answer',
      sender: WRITER,
      type: 'm.room.message',
      origin_server_ts: 200,
      content: answer.getContent(),
      unsigned: {},
    },
    current_user_participated: false,
  };
  const discover = createThreadDiscoveryReader(room);
  const listed = discover(event, null, summary);
  expect(listed).toMatchObject({ indexed: true, presentation: { preview: 'Use compost' } });
  const prior = { ...listed!, unread: false };
  expect(savedThreadMatchesListing(prior, listed)).toBe(true);
  expect(savedThreadMatchesListing(prior, undefined)).toBe(false);
  for (const change of [
    { presentation: { ...prior.presentation!, preview: undefined } },
    { waitingIds: ['$approval'] },
    { unread: true },
    { unreadReply: { eventId: '$answer', ts: 200 } },
  ])
    expect(savedThreadMatchesListing({ ...prior, ...change }, listed)).toBe(false);
  expect(room.getThreads()).toEqual([]);
});

it('keeps an indexed fact through absent or weaker live evidence without claiming history coverage', () => {
  const room = setup();
  const read = createCheckpointRoomReader(room, ME);
  const cached = read(saved, undefined, undefined);
  expect(cached.entry).toMatchObject({
    rootSenderId: WRITER,
    isUnread: true,
    lastActivityTs: 300,
    threadRecord: {
      status: { replyCount: 4 },
      presentation: {
        latestReplyPreviewText: 'Use the wooden planter',
        lastSenderDisplayName: 'Garden Writer',
      },
    },
  });
  const event = root();
  const live = liveEntry(room, event);
  expect(read(saved, live, undefined).entry?.threadRecord.status.replyCount).toBe(4);
  expect(
    read(saved, undefined, { root: event }).entry?.threadRecord.presentation.rootPreviewText
  ).toBe('Plant the lavender');
});

it.each([false, true])(
  'does not treat SDK roots inserted by limited sync as listed (cached bundle: %s)',
  async (hasBundle) => {
    const restoreSupport = enableServerThreadList();
    try {
      const room = setup();
      await room.createThreadsTimelineSets();
      await room.fetchRoomThreads(); // An empty first page, then a root discovered from sync.
      const event = root();
      const surviving = reply('$survivor', 200, 'Use the clay pot');
      if (hasBundle)
        event.setUnsigned({
          'm.relations': { 'm.thread': { count: 1, latest_event: surviving.event } },
        });
      await room.addLiveEvents([event, surviving], { addToState: false, fromCache: hasBundle });
      await vi.waitFor(() =>
        expect(room.threadsTimelineSets[0]?.findEventById('$root')?.getId()).toBe('$root')
      );
      const read = () =>
        createCheckpointRoomReader(room, ME)(saved, liveEntry(room), undefined).entry?.threadRecord;
      expect(read()?.status.replyCount).toBe(4);
      expect(read()?.presentation.latestReplyPreviewText).toBe('Use the wooden planter');
    } finally {
      restoreSupport();
    }
  }
);

it.each([false, true])(
  'uses the actual /threads wire bundle, not stale mapped unsigned (%s)',
  async (withBundle) => {
    const restoreSupport = enableServerThreadList();
    try {
      const room = setup();
      const stale = root();
      const survivor = reply('$survivor', 200, 'Use the clay pot');
      const unsigned = {
        'm.relations': { 'm.thread': { count: 1, latest_event: survivor.event } },
      };
      stale.setUnsigned(unsigned);
      await room.addLiveEvents([stale, survivor], { addToState: false, fromCache: true });
      await room.createThreadsTimelineSets();
      vi.mocked(room.client.http.authedRequest).mockResolvedValueOnce({
        chunk: [{ ...root().event, unsigned: withBundle ? unsigned : {} }],
      });
      await room.fetchRoomThreads();
      const live = liveEntry(room);
      const entry = createCheckpointRoomReader(room, ME)(saved, live, undefined).entry!;
      expect(entry.threadRecord.status.replyCount).toBe(withBundle ? 1 : 4);
      expect(entry.threadRecord.presentation.latestReplyPreviewText).toBe(
        withBundle ? 'Use the clay pot' : 'Use the wooden planter'
      );
    } finally {
      restoreSupport();
    }
  }
);

it('promotes a checkpointed standalone to For Me on my pending first reply', () => {
  const room = setup();
  room.getUnfilteredTimelineSet().addLiveEvent(root(), { addToState: false });
  const standalone = captureLive(room, liveEntry(room));
  const pending = new MatrixEvent({ ...reply('~first', 200, 'Water it').event, sender: ME });
  pending.setStatus(EventStatus.SENDING);
  pending.setTxnId('first');
  room.on(RoomEvent.LocalEchoUpdated, trackPendingThreadEvent);
  room.addPendingEvent(pending, 'first');
  const live = liveEntry(room);
  expect(live).toMatchObject({ isForUser: true, lastActivityTs: 200 });
  const read = createCheckpointRoomReader(room, ME);
  const { entry } = read({ ...standalone, confirmedCount: true }, live);
  expect(entry?.threadRecord.status).toMatchObject({ replyCount: 1, hasPendingSend: true });
  expect(entry).toMatchObject({ isForUser: true, isInvolved: true, lastActivityTs: 200 });
});

it('takes a server-listed decrease and replaces a promoted standalone under the same key', () => {
  const room = setup();
  const event = root();
  const live = listRoot(room, event, reply('$other', 200, 'Try a different pot'));
  const read = createCheckpointRoomReader(room, ME);
  vi.spyOn(room.getThread('$root')!, 'length', 'get').mockReturnValue(4);
  const lower = read(
    {
      ...saved,
      presentation: { ...saved.presentation!, title: { summaryText: 'Planters', messageCount: 4 } },
    },
    live,
    undefined
  );
  expect(lower.entry?.lastActivityTs).toBe(200);
  expect(lower.entry?.threadRecord.status.replyCount).toBe(1);
  expect(lower.entry?.threadRecord.presentation.messageCount).toBe(1);
  expect(matchesThreadPeopleFilter(lower.entry!.threadRecord, [ME])).toBe(false);
  const sameCount = read({ ...saved, replyCount: 1 }, live, undefined);
  expect(sameCount.entry?.lastActivityTs).toBe(300);
  expect(sameCount.entry?.threadRecord.presentation.latestReplyPreviewText).toBe(
    'Use the wooden planter'
  );
  const standalone = read({ ...saved, indexed: false, replyCount: 0 }, live, undefined);
  expect(standalone.entry?.key).toBe(lower.entry?.key);
  expect(standalone.entry?.threadRecord.status.replyCount).toBe(1);
});

it('takes the surviving server preview instead of a detached reply after a count decrease', () => {
  const room = setup();
  const event = root();
  const survivor = reply('$survivor', 200, 'Use the clay pot');
  const live = listRoot(room, event, survivor);
  const detached = reply('$reply', 300, 'Use the wooden planter');
  const read = createCheckpointRoomReader(room, ME);
  const merged = read(saved, live, { root: event, reply: detached });
  expect(merged.entry!.threadRecord.presentation.latestReplyPreviewText).toBe('Use the clay pot');
  expect(merged.next?.fact).toMatchObject({
    replyId: '$survivor',
    replyCount: 1,
    presentation: { preview: 'Use the clay pot' },
  });
  const emptyRoom = setup();
  const emptyRoot = root();
  const empty = listRoot(emptyRoom, emptyRoot);
  const readEmpty = createCheckpointRoomReader(emptyRoom, ME);
  for (const local of [undefined, { root: emptyRoot, reply: detached }]) {
    const { entry, next } = readEmpty(saved, empty, local);
    expect(next!.fact.replyId).toBeUndefined();
    expect(matchesThreadPeopleFilter(entry!.threadRecord, [ME])).toBe(false);
  }
});

it('keeps the saved name until a member profile supplies a current one', () => {
  const room = setup();
  const restored = { root: root(), reply: reply('$reply', 302, 'Use the wooden planter') };
  const read = () => createCheckpointRoomReader(room, ME)(saved, undefined, restored).entry!;
  expect(captureLive(room, read()).presentation?.senderName).toBe('Garden Writer');
  setWriterName(room, 'Garden Planner');
  expect(captureLive(room, read()).presentation?.senderName).toBe('Garden Planner');
});

it('projects current room tags including an explicit clear, then honors removal', () => {
  const room = setup();
  const tags = (content: Record<string, unknown>, ts: number) =>
    new MatrixEvent({
      room_id: ROOM,
      event_id: `$tag${ts}`,
      sender: ME,
      origin_server_ts: ts,
      type: 'com.mindroom.thread.tags',
      state_key: JSON.stringify(['$root', 'planting']),
      content,
    });
  room.currentState.setStateEvents([tags({ set_by: ME, set_at: new Date().toISOString() }, 10)]);
  expect(createCheckpointRoomReader(room, ME)(saved, undefined, undefined).entry?.tags).toEqual([
    'planting',
  ]);
  room.currentState.setStateEvents([tags({}, 20)]);
  expect(createCheckpointRoomReader(room, ME)(saved, undefined, undefined).entry?.tags).toEqual([]);
  room.redactedBundledEdits.add('$root');
  expect(createCheckpointRoomReader(room, ME)(saved, undefined, undefined)).toEqual({
    removed: true,
  });
});

it('names the earlier reply and its edit when a newer title notice is not the preview', () => {
  const room = setup();
  const event = root();
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  const preview = reply('$reply', 200, 'Set out a tray');
  preview.makeReplaced(
    reply('$edit', 250, '* Use two trays', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body: 'Use two trays' },
    })
  );
  const title = reply('$title', 300, 'Potting plans', {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': { version: 1, summary: 'Potting plans' },
  });
  const live = liveEntry(room, event);
  Object.assign(
    live.threadRecord.presentation,
    resolveThreadPresentationSnapshot({
      room,
      threadRootId: '$root',
      rootEvent: event,
      thread: { events: [preview, title], replyToEvent: title, room },
      visibleReplyEvents: [preview, title],
    })
  );
  const fact = captureLive(room, live);
  expect(fact).toMatchObject({
    replyId: '$reply',
    titleId: '$title',
    replyEdit: { eventId: '$edit', ts: 250 },
    presentation: { preview: 'Use two trays' },
  });
  const cold = createCheckpointRoomReader(room, ME);
  expect(
    cold(fact, undefined, undefined).entry?.threadRecord.presentation.latestReplyPreviewText
  ).toBe('Use two trays');
  for (const id of ['$reply', '$edit']) {
    room.redactedBundledEdits.add(id);
    const entry = cold(fact, undefined, undefined).entry;
    expect(entry?.summaryText).toBe('Potting plans');
    expect(entry?.threadRecord.presentation.latestReplyPreviewText).toBeUndefined();
    room.redactedBundledEdits.delete(id);
  }
});

it('keeps a standalone root edit until live catches up and persists the newer revision again', () => {
  const makeEdit = (eventId: string, ts: number, body: string) =>
    new MatrixEvent({
      ...root().event,
      event_id: eventId,
      origin_server_ts: ts,
      content: {
        msgtype: 'm.text',
        body: `* ${body}`,
        'm.new_content': { msgtype: 'm.text', body },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      },
    });
  const room = setup();
  const unedited = root();
  room.getUnfilteredTimelineSet().addLiveEvent(unedited, { addToState: false });
  const edited = root();
  edited.makeReplaced(makeEdit('$correction', 200, 'Plant the rosemary'));
  const snapshot = (event: MatrixEvent) => liveEntry(room, event);
  const fact = captureLive(room, snapshot(edited));
  const read = createCheckpointRoomReader(room, ME);
  for (const local of [undefined, { root: edited }]) {
    const live = snapshot(unedited);
    const merged = read(fact, live, local);
    expect(merged.entry?.summaryText).toBe('Plant the rosemary');
    expect(merged.next?.fact.rootEdit).toEqual({
      eventId: '$correction',
      ts: 200,
    });
  }
  unedited.makeReplaced(makeEdit('$new', 400, 'Plant the thyme'));
  expect(read(fact, snapshot(unedited), { root: edited }).entry?.summaryText).toBe(
    'Plant the thyme'
  );
});

it.each([false, true])('saves a hydrated name without reindexing (listed: %s)', (listed) => {
  const room = setup();
  const answer = reply('$reply', 300, 'Use the wooden planter');
  if (!listed) room.createThread('$root', root(), [], false).addEvents([answer], false);
  const live = listed ? listRoot(room, root(), answer) : liveEntry(room);
  expect(live.threadRecord.presentation.lastSenderDisplayName).toBe(WRITER);
  setWriterName(room, 'Garden Writer');
  const fact = captureLive(room, live);
  if (!listed) expect(fact.confirmedCount).toBeUndefined();
  const restored = createCheckpointRoomReader(setup(), ME)(fact, undefined, undefined).entry!;
  expect(restored.threadRecord.presentation.lastSenderDisplayName).toBe('Garden Writer');
});
