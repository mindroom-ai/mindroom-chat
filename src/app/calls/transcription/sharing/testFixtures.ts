import {
  createClient,
  MatrixEvent,
  MatrixScheduler,
  MemoryStore,
  Room,
  SyncState,
  type MatrixClient,
} from 'matrix-js-sdk';
import { vi } from 'vitest';
import type { CallTranscript } from '../../../matrix/protocol/callTranscript';

export const ME = '@reader:example.org';
export const AGENT = '@mindroom_helper:example.org';
export const SOURCE = '!source:example.org';
export const FIRST = '!first:example.org';
export const SECOND = '!second:example.org';

let serial = 0;
export const seedState = (
  room: Room,
  type: string,
  content: Record<string, unknown>,
  stateKey = ''
) => {
  serial += 1;
  room.currentState.setStateEvents([
    new MatrixEvent({
      type,
      room_id: room.roomId,
      state_key: stateKey,
      sender: ME,
      event_id: `$state${serial}`,
      content,
      origin_server_ts: serial,
    }),
  ]);
};

export const addSpeaker = (room: Room, userId: string, displayname?: string) =>
  seedState(room, 'm.room.member', { membership: 'join', displayname }, userId);

export const encryptRoom = (room: Room) =>
  seedState(room, 'm.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' });

export const makeClient = () => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: ME,
    store: new MemoryStore(),
    // Tests exercise the dialog's explicit retry, not the SDK's timed retries.
    scheduler: new MatrixScheduler(() => -1),
  });
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  return mx;
};

export const makeRoom = (mx: MatrixClient, roomId: string, name?: string) => {
  const room = new Room(roomId, mx, ME);
  mx.store.storeRoom(room);
  seedState(room, 'm.room.create', { creator: ME, room_version: '10' });
  if (name !== undefined) seedState(room, 'm.room.name', { name });
  addSpeaker(room, ME, 'Reader');
  room.updateMyMembership('join');
  room.recalculate();
  return room;
};

export const transcript: CallTranscript = {
  durationSeconds: 125,
  turns: [
    { sender: ME, offsetSeconds: 0, text: 'Opening point' },
    { sender: ME, text: 'Follow-up detail' },
    { sender: AGENT, offsetSeconds: 60, text: 'Discussion point' },
    { sender: ME, offsetSeconds: 95, text: 'Closing point' },
  ],
};
