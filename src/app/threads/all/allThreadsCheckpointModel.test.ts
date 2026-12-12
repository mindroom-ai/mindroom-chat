import { MatrixEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { buildCrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { checkpointFact, createCheckpointRoomReader } from './allThreadsCheckpointModel';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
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
  saved,
} from './test-utils/checkpointFixtures';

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
      cache: { tailLoaded: false, relationSnapshotComplete: false },
      presentation: {
        latestReplyPreviewText: 'Use the wooden planter',
        lastSenderDisplayName: 'Garden Writer',
      },
    },
  });
  const event = root();
  const live = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: event,
    currentUserId: ME,
  })!;
  expect(read(saved, live, undefined).entry?.threadRecord.status.replyCount).toBe(4);
  expect(
    read(saved, undefined, { root: event }).entry?.threadRecord.presentation.rootPreviewText
  ).toBe('Plant the lavender');
});

it.each([false, true])(
  'does not treat SDK roots inserted by limited sync as listed (cached bundle: %s)',
  async (hasBundle) => {
    const previousList = Thread.hasServerSideListSupport;
    const previousThreads = Thread.hasServerSideSupport;
    Thread.hasServerSideListSupport = Thread.hasServerSideSupport = FeatureSupport.Stable;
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
        createCheckpointRoomReader(room, ME)(
          saved,
          buildCrossRoomThreadIndexEntry({
            room,
            threadRootId: '$root',
            currentUserId: ME,
          }),
          undefined
        ).entry?.threadRecord;
      expect(read()?.status.replyCount).toBe(4);
      expect(read()?.presentation.latestReplyPreviewText).toBe('Use the wooden planter');
    } finally {
      Thread.hasServerSideListSupport = previousList;
      Thread.hasServerSideSupport = previousThreads;
    }
  }
);

it.each([false, true])(
  'uses the actual /threads wire bundle, not stale mapped unsigned (%s)',
  async (withBundle) => {
    const previousList = Thread.hasServerSideListSupport;
    const previousThreads = Thread.hasServerSideSupport;
    Thread.hasServerSideListSupport = Thread.hasServerSideSupport = FeatureSupport.Stable;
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
      const live = buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: '$root',
        currentUserId: ME,
      });
      const entry = createCheckpointRoomReader(room, ME)(saved, live, undefined).entry!;
      expect(entry.threadRecord.status.replyCount).toBe(withBundle ? 1 : 4);
      expect(entry.threadRecord.presentation.latestReplyPreviewText).toBe(
        withBundle ? 'Use the clay pot' : 'Use the wooden planter'
      );
    } finally {
      Thread.hasServerSideListSupport = previousList;
      Thread.hasServerSideSupport = previousThreads;
    }
  }
);

it('takes a server-listed decrease and replaces a promoted standalone under the same key', () => {
  const room = setup();
  const event = root();
  const live = listRoot(room, event, reply('$other', 200, 'Try a different pot'));
  const read = createCheckpointRoomReader(room, ME);
  const lower = read(saved, live, undefined);
  expect(lower.entry?.lastActivityTs).toBe(200);
  expect(lower.entry?.threadRecord.status.replyCount).toBe(1);
  const sameCount = read(
    { ...saved, presentation: { ...saved.presentation!, replyCount: 1 } },
    live,
    undefined
  );
  expect(sameCount.entry?.lastActivityTs).toBe(300);
  expect(sameCount.entry?.threadRecord.presentation.latestReplyPreviewText).toBe(
    'Use the wooden planter'
  );
  const standalone = read(
    { ...saved, indexed: false, presentation: { ...saved.presentation!, replyCount: 0 } },
    live,
    undefined
  );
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
  const merged = read(saved, live, { root: event, reply: detached }).entry!;
  expect(merged.threadRecord.presentation.latestReplyPreviewText).toBe('Use the clay pot');
  expect(checkpointFact(room, live, true, saved, { reply: detached })).toMatchObject({
    replyId: '$survivor',
    presentation: { replyCount: 1, preview: 'Use the clay pot' },
  });
  const emptyRoom = setup();
  const emptyRoot = root();
  const empty = listRoot(emptyRoom, emptyRoot);
  const afterLastReply = createCheckpointRoomReader(emptyRoom, ME)(saved, empty, {
    root: emptyRoot,
    reply: detached,
  }).entry!;
  expect(checkpointFact(emptyRoom, empty, true, saved).replyId).toBeUndefined();
  expect(matchesThreadPeopleFilter(afterLastReply.threadRecord, [ME])).toBe(false);
});

it('keeps the saved name until a member profile supplies a current one', () => {
  const room = setup();
  const restored = { root: root(), reply: reply('$reply', 302, 'Use the wooden planter') };
  const read = () => createCheckpointRoomReader(room, ME)(saved, undefined, restored).entry!;
  expect(checkpointFact(room, read(), true).presentation?.senderName).toBe('Garden Writer');
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...root().event,
      type: 'm.room.member',
      state_key: WRITER,
      content: { membership: 'join', displayname: 'Garden Planner' },
    }),
  ]);
  expect(checkpointFact(room, read(), true).presentation?.senderName).toBe('Garden Planner');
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
  expect(
    createCheckpointRoomReader(room, ME)(saved, undefined, undefined, new Set(['$root']))
  ).toEqual({ removed: true });
});

it('names the earlier reply and its edit when a newer title notice is not the preview', () => {
  const room = setup();
  const event = root();
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  const makeReply = (id: string, ts: number, body: string, extra = {}) =>
    new MatrixEvent({
      ...event.event,
      event_id: id,
      origin_server_ts: ts,
      content: {
        msgtype: 'm.text',
        body,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        ...extra,
      },
    });
  const reply = makeReply('$reply', 200, 'Set out a tray');
  reply.makeReplaced(
    makeReply('$edit', 250, '* Use two trays', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body: 'Use two trays' },
    })
  );
  const title = makeReply('$title', 300, 'Potting plans', {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': { version: 1, summary: 'Potting plans' },
  });
  const live = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: event,
    currentUserId: ME,
  })!;
  Object.assign(
    live.threadRecord.presentation,
    resolveThreadPresentationSnapshot({
      room,
      threadRootId: '$root',
      rootEvent: event,
      thread: { events: [reply, title], replyToEvent: title, room },
      visibleReplyEvents: [reply, title],
    })
  );
  const fact = checkpointFact(room, live, true);
  expect(fact).toMatchObject({
    replyId: '$reply',
    titleId: '$title',
    presentation: {
      preview: 'Use two trays',
      replyEdit: { eventId: '$edit', ts: 250 },
    },
  });
  const cold = createCheckpointRoomReader(room, ME);
  expect(
    cold(fact, undefined, undefined).entry?.threadRecord.presentation.latestReplyPreviewText
  ).toBe('Use two trays');
  for (const id of ['$reply', '$edit'])
    expect(cold(fact, undefined, undefined, new Set([id]))).toEqual({ removed: true });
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
  const snapshot = (threadRootEvent: MatrixEvent) =>
    buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: '$root',
      threadRootEvent,
      currentUserId: ME,
    })!;
  const fact = checkpointFact(room, snapshot(edited), false);
  const read = createCheckpointRoomReader(room, ME);
  for (const local of [undefined, { root: edited }]) {
    const merged = read(fact, snapshot(unedited), local);
    expect(merged.entry?.summaryText).toBe('Plant the rosemary');
    expect(
      checkpointFact(room, snapshot(unedited), false, fact, local).presentation?.rootEdit
    ).toEqual({
      eventId: '$correction',
      ts: 200,
    });
  }
  unedited.makeReplaced(makeEdit('$new', 400, 'Plant the thyme'));
  expect(read(fact, snapshot(unedited), { root: edited }).entry?.summaryText).toBe(
    'Plant the thyme'
  );
});

it('saves the name shown after member hydration without rebuilding the live index entry', () => {
  const room = setup();
  const live = listRoot(room, root(), reply('$reply', 300, 'Use the wooden planter'));
  expect(live.threadRecord.presentation.lastSenderDisplayName).toBe(WRITER);
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...root().event,
      type: 'm.room.member',
      state_key: WRITER,
      content: { membership: 'join', displayname: 'Garden Writer' },
    }),
  ]);
  const fact = checkpointFact(room, live, true);
  const restored = createCheckpointRoomReader(setup(), ME)(fact, undefined, undefined).entry!;
  expect(restored.threadRecord.presentation.lastSenderDisplayName).toBe('Garden Writer');
});
