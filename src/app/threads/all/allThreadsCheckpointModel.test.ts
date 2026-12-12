import { createClient, EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { expect, it, vi } from 'vitest';
import type { AllThreadsFact } from '../../event-store/cache/eventRepository';
import { matchesThreadPeopleFilter } from '../../event-store/threads/threadPeopleFilter';
import { resolveThreadPresentationSnapshot } from '../../event-store/threads/threadPresentation';
import {
  buildCrossRoomThreadIndexEntry,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { checkpointFact, createCheckpointRoomReader } from './allThreadsCheckpointModel';

import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { ORIGINAL_SENDER_KEY } from '../../matrix/protocol/originalSender';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { createThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';

const ME = '@reader:example.org';
const WRITER = '@writer:example.org';
const ROOM = '!orchard:example.org';
const root = () =>
  new MatrixEvent({
    room_id: ROOM,
    event_id: '$root',
    sender: WRITER,
    origin_server_ts: 100,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Plant the lavender' },
  });
const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
  const room = new Room(ROOM, mx, ME, { timelineSupport: true });
  mx.store.storeRoom(room);
  return room;
};
const reply = (id: string, ts: number, body: string) =>
  new MatrixEvent({
    ...root().event,
    event_id: id,
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  });
const listRoot = (
  room: Room,
  event: MatrixEvent,
  latestReply?: MatrixEvent,
  count = Number(!!latestReply)
) => {
  event.setUnsigned({
    'm.relations': { 'm.thread': { count, latest_event: latestReply?.event } },
  });
  if (latestReply) {
    event.setThread(room.createThread('$root', event, [], false));
    const thread = room.getThread('$root')!;
    latestReply.setThread(thread);
    thread.addEvents([latestReply], false);
  }
  room.processListedThreadRoots([event], true, [event.event]);
  const list = new EventTimelineSet(room);
  list.addLiveEvent(event, { addToState: false });
  const sets: EventTimelineSet[] = room.threadsTimelineSets;
  sets.push(list);
  return buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: event,
    currentUserId: ME,
  })!;
};
const saved: AllThreadsFact = {
  id: '$root',
  indexed: true,
  activity: 300,
  replyId: '$reply',
  presentation: {
    rootTs: 100,
    rootSender: WRITER,
    latestSender: WRITER,
    latestTs: 300,
    replyCount: 4,
    unread: true,
    involved: true,
    forUser: true,
    root: 'Plant the lavender',
    preview: 'Use the wooden planter',
    senderName: 'Garden Writer',
    participants: [WRITER],
    people: [WRITER, ME],
    replyEdit: { eventId: '$edit', ts: 301 },
  },
};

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
        event.setUnsigned({ 'm.relations': { 'm.thread': { count: 1, latest_event: surviving.event } } });
      await room.addLiveEvents([event, surviving], { addToState: false, fromCache: hasBundle });
      await vi.waitFor(() => expect(room.threadsTimelineSets[0]?.findEventById('$root')?.getId()).toBe('$root'));
      const read = () => createCheckpointRoomReader(room, ME)(saved, buildCrossRoomThreadIndexEntry({
        room, threadRootId: '$root', currentUserId: ME,
      }), undefined).entry?.threadRecord;
      expect(read()?.status.replyCount).toBe(4);
      expect(read()?.presentation.latestReplyPreviewText).toBe('Use the wooden planter');

    } finally {
      Thread.hasServerSideListSupport = previousList;
      Thread.hasServerSideSupport = previousThreads;
    }
  }
);

it.each([false, true])('uses the actual /threads wire bundle, not stale mapped unsigned (%s)', async (withBundle) => {
  const previous = Thread.hasServerSideListSupport;
  Thread.hasServerSideListSupport = FeatureSupport.Stable;
  try {
    const room = setup();
    const stale = root();
    const survivor = reply('$survivor', 200, 'Use the clay pot');
    const unsigned = { 'm.relations': { 'm.thread': { count: 1, latest_event: survivor.event } } };
    stale.setUnsigned(unsigned);
    await room.addLiveEvents([stale, survivor], { addToState: false, fromCache: true });
    await room.createThreadsTimelineSets();
    vi.mocked(room.client.http.authedRequest).mockResolvedValueOnce({ chunk: [
      { ...root().event, unsigned: withBundle ? unsigned : {} },
    ] });
    await room.fetchRoomThreads();
    const live = buildCrossRoomThreadIndexEntry({ room, threadRootId: '$root', currentUserId: ME });
    const entry = createCheckpointRoomReader(room, ME)(saved, live, undefined).entry!;
    expect(entry.threadRecord.status.replyCount).toBe(withBundle ? 1 : 4);
    expect(entry.threadRecord.presentation.latestReplyPreviewText).toBe(withBundle ? 'Use the clay pot' : 'Use the wooden planter');
  } finally {
    Thread.hasServerSideListSupport = previous;
  }
});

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
  expect(checkpointFact(room, merged, true, saved)).toMatchObject({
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
  expect(checkpointFact(emptyRoom, afterLastReply, true, saved).replyId).toBeUndefined();
  expect(matchesThreadPeopleFilter(afterLastReply.threadRecord, [ME])).toBe(false);
});

const enableEncryption = (room: Room) =>
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...root().event,
      event_id: '$encryption',
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);

const decrypted = (event: MatrixEvent) => {
  const encrypted = new MatrixEvent({
    ...event.event,
    type: 'm.room.encrypted',
    content: {
      algorithm: 'm.megolm.v1.aes-sha2',
      ciphertext: 'opaque',
      'm.relates_to': event.event.content?.['m.relates_to'],
    },
  });
  encrypted['setClearData']({
    clearEvent: { type: event.getType(), content: event.getContent() },
  });
  return encrypted;
};

it.each(['readable', 'without its key'] as const)(
  'drops a removed detached encrypted reply when the older survivor is %s',
  (survivorState) => {
    const event = decrypted(root());
    const detached = decrypted(reply('$reply', 300, 'Use the wooden planter'));
    const warm = setup();
    enableEncryption(warm);
    const saved = checkpointFact(warm, listRoot(warm, event, detached, 4), true);
    expect(saved.replyId).toBe('$reply');
    expect(saved).not.toHaveProperty('presentation');

    const room = setup();
    enableEncryption(room);
    const refreshed = decrypted(root());
    const ciphertext = decrypted(reply('$survivor', 200, 'Use the clay pot'));
    const survivor = survivorState === 'readable' ? ciphertext : new MatrixEvent(ciphertext.event);
    const live = listRoot(room, refreshed, survivor);
    expect(live.threadRecord.status.replyCount).toBe(1);
    const merged = createCheckpointRoomReader(room, ME)(saved, live, {
      root: event,
      reply: detached,
    });
    expect(merged.entry?.threadRecord.presentation.latestReplyPreviewText).toBe(
      survivorState === 'readable' ? 'Use the clay pot' : undefined
    );
    const next = checkpointFact(room, merged.entry!, true, saved);
    expect(next.replyId).toBe('$survivor');
    expect(next).not.toHaveProperty('presentation');
  }
);

it.each(['own reply', 'mention'] as const)(
  'reopens an encrypted thread by another user in For Me from a decrypted %s',
  (kind) => {
    const event = decrypted(root());
    const raw = reply('$reply', 300, 'Plant them together').event;
    const detached = decrypted(
      new MatrixEvent(
        kind === 'own reply'
          ? { ...raw, sender: ME }
          : { ...raw, content: { ...raw.content, 'm.mentions': { user_ids: [ME] } } }
      )
    );
    const warm = setup();
    enableEncryption(warm);
    const live = listRoot(warm, event, detached);
    expect(live.isForUser).toBe(true);
    const saved = checkpointFact(warm, live, true);
    expect(saved).not.toHaveProperty('presentation');
    expect(JSON.stringify(saved)).not.toContain('Plant them together');

    const cold = setup();
    enableEncryption(cold);
    const read = createCheckpointRoomReader(cold, ME);
    // Even without participation evidence on disk, the decrypted reply should count.
    const previewOnly = { ...saved, ownReplyId: undefined };
    expect(read(previewOnly, undefined, { root: event, reply: detached }).entry).toMatchObject({
      isInvolved: true,
      isForUser: true,
    });
    const offscreen = read(saved, undefined, undefined).entry!;
    expect(offscreen.isForUser).toBe(kind === 'own reply');
    expect(checkpointFact(cold, offscreen, true, saved)).toMatchObject({
      ownReplyId: kind === 'own reply' ? '$reply' : undefined,
    });
    // Re-listing the same reply in a summary isn't the same as loading it in the timeline.
    const thread = cold.createThread('$root', decrypted(root()), [], false);
    vi.spyOn(thread, 'replyToEvent', 'get').mockReturnValue(detached);
    expect(read(previewOnly, undefined, { root: event, reply: detached }).entry?.isForUser).toBe(
      true
    );

    const refreshed = setup();
    enableEncryption(refreshed);
    const empty = listRoot(refreshed, decrypted(root()));
    expect(
      createCheckpointRoomReader(refreshed, ME)(saved, empty, undefined).entry?.isForUser
    ).toBe(false);
  }
);

it('keeps an offscreen encrypted own root in For Me using only its wire sender', () => {
  const room = setup();
  enableEncryption(room);
  const read = createCheckpointRoomReader(room, ME);
  const pointer = { id: '$offscreen', indexed: true, activity: 300, senderId: ME, unread: false };
  expect(read(pointer, undefined, undefined).entry).toMatchObject({
    isInvolved: true,
    isForUser: true,
  });
});

it('keeps known People and For Me when the server only rediscovers the latest reply', () => {
  const room = setup();
  const event = root();
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  const live = listRoot(room, event, reply('$reply', 300, 'Use the wooden planter'), 4);
  expect(matchesThreadPeopleFilter(live.threadRecord, [ME])).toBe(false);
  const warm = setup();
  const own = reply('$mine', 200, 'Use the wooden planter');
  own.event.sender = ME;
  const fromWarm = checkpointFact(warm, listRoot(warm, root(), own, 4), true);
  const merged = createCheckpointRoomReader(room, ME)(fromWarm, live, undefined);
  expect(matchesThreadPeopleFilter(merged.entry!.threadRecord, [ME])).toBe(true);
  expect(merged.entry).toMatchObject({ isInvolved: true, isForUser: true });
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

it('matches For Me from a locally decrypted root by the viewer without a live entry', () => {
  const room = setup();
  const event = root();
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...event.event,
      event_id: '$encryption',
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);
  const encrypted = new MatrixEvent({
    ...event.event,
    sender: ME,
    type: 'm.room.encrypted',
    content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
  });
  encrypted['setClearData']({
    clearEvent: { type: event.getType(), content: event.getContent() },
  });
  const merged = createCheckpointRoomReader(room, ME)(
    { id: '$root', activity: 100, indexed: false, senderId: ME },
    undefined,
    { root: encrypted }
  );
  expect(merged.entry).toMatchObject({ isInvolved: true, isForUser: true });
  expect(checkpointFact(room, merged.entry!, false)).not.toHaveProperty('presentation');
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

it('does not reconstruct earlier plaintext in a room that is now encrypted', () => {
  const room = setup();
  const event = root();
  const live = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: event,
    currentUserId: ME,
  })!;
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: ROOM,
      event_id: '$encryption',
      sender: ME,
      origin_server_ts: 400,
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);
  expect(checkpointFact(room, live, true)).not.toHaveProperty('presentation');
  expect(
    createCheckpointRoomReader(room, ME)(saved, undefined, { root: event }).entry?.rootPreviewText
  ).toBeUndefined();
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
    expect(checkpointFact(room, merged.entry!, false).presentation?.rootEdit).toEqual({
      eventId: '$correction',
      ts: 200,
    });
  }
  unedited.makeReplaced(makeEdit('$new', 400, 'Plant the thyme'));
  expect(read(fact, snapshot(unedited), { root: edited }).entry?.summaryText).toBe(
    'Plant the thyme'
  );
});

it('keeps text-free unread and sender evidence outside the viewport until the current receipts read it', () => {
  const room = setup();
  const event = root();
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...event.event,
      state_key: '',
      type: 'm.room.encryption',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);
  const live = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: event,
    currentUserId: ME,
  })!;
  const fact = checkpointFact(room, live, false);
  expect(fact).toMatchObject({ senderId: WRITER, rootTs: 100, unread: true });
  expect(JSON.stringify(fact)).not.toContain('lavender');
  const cold = setup();
  expect(createCheckpointRoomReader(cold, ME)(fact, undefined, undefined).entry).toMatchObject({
    rootSenderId: WRITER,
    isUnread: true,
  });
  expect(
    createCheckpointRoomReader(cold, ME)(
      { id: '$root', activity: 100, indexed: true },
      undefined,
      undefined
    ).entry
  ).toBeUndefined();
  cold.addReceipt(
    new MatrixEvent({
      room_id: ROOM,
      type: 'm.receipt',
      content: {
        $last: { 'm.read': { [ME]: { ts: 300 } } },
      },
    })
  );
  expect(createCheckpointRoomReader(cold, ME)(fact, undefined, undefined).entry?.isUnread).toBe(
    false
  );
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
  const fact = checkpointFact(warm, readEntry, true);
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

it('drops a standalone mention when a readable root edit removes it', () => {
  const room = setup();
  const original = root();
  original.event.content!['m.mentions'] = { user_ids: [ME] };
  room.getUnfilteredTimelineSet().addLiveEvent(original, { addToState: false });
  const build = () =>
    buildCrossRoomThreadIndexEntry({ room, threadRootId: '$root', currentUserId: ME })!;
  const warm = build();
  expect(warm.isInvolved).toBe(true);
  const fact = checkpointFact(room, warm, false);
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
    const warm = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: '$root',
      threadRootEvent: event,
      currentUserId: ME,
    })!;
    expect(warm.isForUser).toBe(true);
    const fact = checkpointFact(room, warm, false);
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
