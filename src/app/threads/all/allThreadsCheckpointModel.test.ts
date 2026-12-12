import { createClient, EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import type { AllThreadsFact } from '../../event-store/cache/eventRepository';
import { buildCrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import { checkpointFact, createCheckpointRoomReader } from './allThreadsCheckpointModel';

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
const setup = () =>
  new Room(ROOM, createClient({ baseUrl: 'https://example.org', userId: ME }), ME);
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
    messageCount: 4,
    unread: true,
    involved: true,
    forUser: true,
    root: 'Plant the lavender',
    preview: 'Use the wooden planter',
    senderName: 'Garden Writer',
    participants: [WRITER],
    people: [WRITER, ME],
    repliers: [WRITER],
    replyEdit: { eventId: '$edit', ts: 301 },
  },
};

it('keeps an indexed fact through absent or weaker live evidence without claiming history coverage', () => {
  const room = setup();
  const read = createCheckpointRoomReader(room, ME);
  const cached = read(saved, undefined, undefined);
  expect(cached.retire).toBe(false);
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

it('takes a server-listed decrease and replaces a promoted standalone under the same key', () => {
  const room = setup();
  const event = root();
  const list = new EventTimelineSet(room);
  list.addLiveEvent(event, { addToState: false });
  const sets: EventTimelineSet[] = room.threadsTimelineSets;
  sets.push(list);
  const live = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: event,
    currentUserId: ME,
  })!;
  live.threadRecord.status.replyCount = 1;
  live.threadRecord.presentation.messageCount = 1;
  live.lastActivityTs = 200;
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
  ).toEqual({ retire: true });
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
