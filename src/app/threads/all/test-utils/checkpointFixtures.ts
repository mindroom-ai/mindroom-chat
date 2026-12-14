import { createClient, EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { vi } from 'vitest';
import type { AllThreadsFact } from '../../../event-store/cache/eventRepository';
import { createCheckpointRoomReader } from '../allThreadsCheckpointModel';
import { buildCrossRoomThreadIndexEntry } from '../../cross-room/crossRoomThreadIndex';

export const ME = '@reader:example.org';
export const WRITER = '@writer:example.org';
export const ROOM = '!orchard:example.org';
export const root = () =>
  new MatrixEvent({
    room_id: ROOM,
    event_id: '$root',
    sender: WRITER,
    origin_server_ts: 100,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Plant the lavender' },
  });
export const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
  const room = new Room(ROOM, mx, ME, { timelineSupport: true });
  mx.store.storeRoom(room);
  return room;
};
export const reply = (id: string, ts: number, body: string, extra = {}) =>
  new MatrixEvent({
    ...root().event,
    event_id: id,
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      ...extra,
    },
  });
export const liveEntry = (room: Room, threadRootEvent?: MatrixEvent) =>
  buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: threadRootEvent?.getId() ?? '$root',
    threadRootEvent,
    currentUserId: room.myUserId,
  })!;

export const listRoot = (
  room: Room,
  event: MatrixEvent,
  latestReply?: MatrixEvent,
  count = Number(!!latestReply)
) => {
  event.setUnsigned({
    'm.relations': { 'm.thread': { count, latest_event: latestReply?.event } },
  });
  if (latestReply) {
    const thread = room.createThread('$root', event, [], false);
    event.setThread(thread);
    latestReply.setThread(thread);
    thread.addEvents([latestReply], false);
  }
  room.processListedThreadRoots([event], true, [event.event]);
  const list = new EventTimelineSet(room);
  list.addLiveEvent(event, { addToState: false });
  const sets: EventTimelineSet[] = room.threadsTimelineSets;
  sets.push(list);
  return liveEntry(room, event);
};
export const saved: AllThreadsFact = {
  id: '$root',
  indexed: true,
  activity: 300,
  replyId: '$reply',
  rootTs: 100,
  senderId: WRITER,
  replyCount: 4,
  unread: true,
  replyTs: 300,
  replyEdit: { eventId: '$edit', ts: 301 },
  presentation: {
    latestSender: WRITER,
    mentionsViewer: true,
    originalSenderIsViewer: true,
    root: 'Plant the lavender',
    preview: 'Use the wooden planter',
    senderName: 'Garden Writer',
    participants: [WRITER],
    people: [WRITER, ME],
  },
};

export const enableEncryption = (room: Room) =>
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...root().event,
      event_id: '$encryption',
      type: 'm.room.encryption',
      state_key: '',
      content: { algorithm: 'm.megolm.v1.aes-sha2' },
    }),
  ]);

export const decrypted = (event: MatrixEvent) => {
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

export const captureLive = (room: Room, live: ReturnType<typeof liveEntry>) =>
  createCheckpointRoomReader(room, room.myUserId)(undefined, live).next!.fact;
