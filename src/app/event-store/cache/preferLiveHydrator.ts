import type { IEvent, MatrixEvent, Room } from 'matrix-js-sdk';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { createPreferLiveEventMapper, decryptWithoutCacheWriteThrough } from './eventRepository';

/** Map and decrypt a room observation without triggering a separate cache write. */
export const createPreferLiveHydrator = (room: Room, onMapped?: (event: MatrixEvent) => void) => {
  const { client } = room;
  const map = createPreferLiveEventMapper(room, client.getEventMapper({ decrypt: false }));
  return async (raw: Partial<IEvent>) => {
    const event = map({ ...raw, room_id: room.roomId });
    onMapped?.(event);
    await decryptWithoutCacheWriteThrough(client, event);
    const edit = getAppliedEdit(event);
    if (edit) {
      edit.event.room_id ??= room.roomId;
      await decryptWithoutCacheWriteThrough(client, edit);
    }
    return event;
  };
};
