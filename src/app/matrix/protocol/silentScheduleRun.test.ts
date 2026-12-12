import { createClient, EventType, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import { describe, expect, it } from 'vitest';
import { MINDROOM_ACCOUNTS_STATE_EVENT, MINDROOM_ROUTER_STATE_EVENT } from './routerBinding';
import {
  isSilentScheduledEvent,
  isSilentScheduledRawEvent,
  SILENT_SCHEDULE_RUN_EVENT_TYPE,
} from './silentScheduleRun';
import { trustAgentsOfViewer } from './untrustedContent';

const ROOM = '!shared:first.example';
const FIRST = '@reader:first.example';
const SECOND = '@reader:second.example';
const FIRST_AGENT = '@mindroom_helper:first.example';
const SECOND_AGENT = '@mindroom_helper:second.example';

const roomFor = (userId: string) =>
  new Room(ROOM, createClient({ baseUrl: 'https://example.org', userId }), userId);
const marked = (sender: string, roomId = ROOM): Partial<IEvent> => ({
  type: EventType.RoomMessageEncrypted,
  sender,
  room_id: roomId,
  content: { ciphertext: 'sample', 'io.mindroom.silent_scheduled': true },
});

const classifySdkEvent = (raw: Partial<IEvent>, room?: Room) =>
  isSilentScheduledEvent(new MatrixEvent(raw), room);

describe.each([
  ['raw event', isSilentScheduledRawEvent],
  ['SDK event', classifySdkEvent],
] as const)('silent schedule sender trust: %s', (_, classify) => {
  it('trusts only the owning room account’s homeserver when both accounts are initialized', () => {
    trustAgentsOfViewer(FIRST);
    trustAgentsOfViewer(SECOND);
    const firstRoom = roomFor(FIRST);
    const secondRoom = roomFor(SECOND);
    expect(classify(marked(FIRST_AGENT), firstRoom)).toBe(true);
    expect(classify(marked(SECOND_AGENT), firstRoom)).toBe(false);
    expect(classify(marked(FIRST_AGENT), secondRoom)).toBe(false);
    expect(classify(marked(SECOND_AGENT), secondRoom)).toBe(true);
  });

  it('requires a matching room context to trust a marker, not a dedicated audit type', () => {
    trustAgentsOfViewer(FIRST);
    const room = roomFor(FIRST);
    const raw = marked(FIRST_AGENT);
    expect(classify(raw)).toBe(false);
    expect(classify(marked(FIRST_AGENT, '!different:first.example'), room)).toBe(false);
    expect(classify({ ...raw, room_id: undefined }, room)).toBe(true);
    expect(classify({ ...raw, type: SILENT_SCHEDULE_RUN_EVENT_TYPE })).toBe(true);
  });

  it('excludes state events even when they have a marker or a dedicated audit type', () => {
    const room = roomFor(FIRST);
    const state = { ...marked(FIRST_AGENT), state_key: '' };
    expect(classify(state, room)).toBe(false);
    expect(classify({ ...state, type: SILENT_SCHEDULE_RUN_EVENT_TYPE }, room)).toBe(false);
  });

  it.each([
    ['@mindroom_steward:first.example', '@custom_helper:second.example'],
    ['@steward:first.example', '@custom_helper:first.example'],
  ])('does not confer silent status through %s for %s', (router, rostered) => {
    const room = roomFor(FIRST);
    const state = (type: string, state_key: string, content: object) =>
      new MatrixEvent({ type, room_id: ROOM, sender: router, state_key, content });
    room.currentState.setStateEvents([
      state(EventType.RoomCreate, '', { room_version: '11' }),
      state(EventType.RoomPowerLevels, '', { users: { [router]: 100 } }),
      state(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
      state(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts: [rostered] }),
    ]);
    expect(classify(marked(rostered), room)).toBe(false);
  });
});

it.each(['wire', 'clear'] as const)('uses the envelope sender with a %s marker', async (layer) => {
  const wire = layer === 'wire';
  const room = roomFor(FIRST);
  const clearContent = wire ? {} : { 'io.mindroom.silent_scheduled': true };
  const makeEvent = async (sender: string) => {
    const raw = marked(sender);
    const event = new MatrixEvent(wire ? raw : { ...raw, content: { ciphertext: 'sample' } });
    await event.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: { type: EventType.RoomMessage, sender: FIRST_AGENT, content: clearContent },
      }),
    } as never);
    return event;
  };
  expect(isSilentScheduledEvent(await makeEvent(FIRST_AGENT), room)).toBe(true);
  expect(isSilentScheduledEvent(await makeEvent(SECOND_AGENT), room)).toBe(false);
});
