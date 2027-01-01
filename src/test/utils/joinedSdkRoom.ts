import { ClientEvent, type MatrixClient } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { SyncApi } from 'matrix-js-sdk/lib/sync';

/** Use the SDK's sync room factory so room and room-state events reach the real client. */
export const joinedSdkRoomFactory = (mx: MatrixClient) => {
  const sync = new SyncApi(mx, {}, { logger, canResetEntireTimeline: () => true });
  return (id: string) => {
    const room = sync.createRoom(id);
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
    mx.emit(ClientEvent.Room, room);
    return room;
  };
};
