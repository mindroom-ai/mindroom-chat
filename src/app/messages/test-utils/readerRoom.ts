import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { vi } from 'vitest';

export const ME = '@me:example.org';
export const SENDER = '@sender:example.org';
export const AVERY = '@avery:example.org';
export const SAM = '@sam:example.org';
const ROOM_ID = '!room:example.org';

export const message = (id: string, ts: number, threadId?: string, sender = SENDER) =>
  new MatrixEvent({
    room_id: ROOM_ID,
    type: 'm.room.message',
    sender,
    event_id: id,
    origin_server_ts: ts,
    content: {
      msgtype: 'm.text',
      body: id,
      ...(threadId && { 'm.relates_to': { rel_type: 'm.thread', event_id: threadId } }),
    },
  });

export const readerRoom = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(ROOM_ID, mx, ME);
  mx.store.storeRoom(room);
  const join = (userId: string, displayname?: string) =>
    room.currentState.setStateEvents([
      new MatrixEvent({
        room_id: ROOM_ID,
        type: 'm.room.member',
        state_key: userId,
        sender: userId,
        content: { membership: 'join', displayname },
      }),
    ]);
  join(ME);
  join(SENDER);
  join(AVERY, 'Avery');
  return { mx, room, join };
};
