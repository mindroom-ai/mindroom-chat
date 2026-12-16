import { MatrixEvent, Room, type MatrixClient, type Thread } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { makeUiRoom, viewerId } from '../../ui-actions/testUtils';
import { getForwardTargets, getForwardThreads } from './forwardTargets';

function roomFixture(mx: MatrixClient, name: string, ts: number, power?: number) {
  const room = new Room(`!${name}:example.org`, mx, viewerId);
  room.name = name;
  vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
  vi.spyOn(room, 'getLastActiveTimestamp').mockReturnValue(ts);
  const state = (type: string, content: object) =>
    room.currentState.setStateEvents([
      new MatrixEvent({ room_id: room.roomId, event_id: `$${type}`, state_key: '', type, content }),
    ]);
  if (power !== undefined)
    state('m.room.power_levels', { events: { 'm.room.message': power }, users_default: 0 });
  return { room, state };
}

it('filters joined writable rooms and DMs, sorts by activity, and blocks plaintext for an encrypted source', () => {
  const { mx } = makeUiRoom();
  const { room: publicRoom } = roomFixture(mx, 'Project', 2, 0);
  vi.spyOn(publicRoom, 'getCanonicalAlias').mockReturnValue('#launch:example.org');
  const { room: dm, state: dmState } = roomFixture(mx, 'Alice', 5);
  dmState('m.room.encryption', { algorithm: 'm.megolm.v1.aes-sha2' });
  const { room: space, state: spaceState } = roomFixture(mx, 'Space', 9);
  spaceState('m.room.create', { type: 'm.space' });
  const { room: emoji, state: emojiState } = roomFixture(mx, 'Emoji', 11);
  emojiState('m.room.create', { type: 'io.mindroom.emoji' });
  const { room: tombstoned, state: tombstone } = roomFixture(mx, 'Old', 10);
  tombstone('m.room.tombstone', { replacement_room: publicRoom.roomId });
  const { room: forbidden } = roomFixture(mx, 'Forbidden', 19, 50);
  const { room: left } = roomFixture(mx, 'Left', 30);
  vi.mocked(left.getMyMembership).mockReturnValue('leave');
  const rooms = [forbidden, publicRoom, dm, space, emoji, tombstoned, left];
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) => rooms.find((room) => room.roomId === id) ?? null
  );
  const ids = rooms.map(({ roomId }) => roomId);
  const direct = new Set([dm.roomId]);
  const targets = getForwardTargets(mx, ids, direct, true, '');
  expect(targets.map(({ name, dm: isDm, blockedReason }) => [name, isDm, blockedReason])).toEqual([
    ['Alice', true, undefined],
    ['Project', false, 'encrypted_to_plaintext'],
  ]);
  expect(getForwardTargets(mx, ids, direct, false, '  LAUNCH ').map(({ room }) => room)).toEqual([
    publicRoom,
  ]);
});

it('sorts by visible reply activity, including unopened threads, with safe root previews', () => {
  const { room } = makeUiRoom();
  const reply = (rootId: string, ts: number, type = 'm.room.message') =>
    new MatrixEvent({
      event_id: `$reply-${ts}`,
      type,
      room_id: room.roomId,
      origin_server_ts: ts,
      content: { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } },
    });
  const thread = (
    id: string,
    body: string,
    rootTs: number,
    {
      events = [],
      replyToEvent,
      bundled,
      type = 'm.room.message',
    }: {
      events?: MatrixEvent[];
      replyToEvent?: MatrixEvent;
      bundled?: MatrixEvent;
      type?: string;
    } = {}
  ) => {
    const liveTimeline = { getEvents: () => events, getNeighbouringTimeline: () => null };
    return {
      id,
      rootEvent: new MatrixEvent({
        event_id: id,
        type,
        room_id: room.roomId,
        origin_server_ts: rootTs,
        content: { msgtype: 'm.text', body },
        unsigned: bundled && { 'm.relations': { 'm.thread': { latest_event: bundled.event } } },
      }),
      liveTimeline,
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => liveTimeline }),
      lastReply: () => events.at(-1),
      replyToEvent,
    } as unknown as Thread;
  };
  const threads = [
    thread('$loaded', 'Loaded', 6, {
      events: [reply('$loaded', 8), reply('$loaded', 100, 'com.mindroom.thread.tag')],
    }),
    thread('$unopened', '> <@a:b> old quote\n\nOlder root', 1, {
      replyToEvent: reply('$unopened', 12),
    }),
    thread('$bundled', 'Bundled', 2, { bundled: reply('$bundled', 10) }),
    thread('~local', 'Pending', 20),
    thread('$encrypted', 'Not readable', 9, { type: 'm.room.encrypted' }),
  ];
  vi.spyOn(room, 'getThreads').mockReturnValue(threads);
  vi.spyOn(room, 'getThread').mockImplementation((id) => threads.find((t) => t.id === id) ?? null);
  expect(getForwardThreads(room)).toEqual([
    { id: '$unopened', title: 'Older root', ts: 12 },
    { id: '$bundled', title: 'Bundled', ts: 10 },
    { id: '$encrypted', title: undefined, ts: 9 },
    { id: '$loaded', title: 'Loaded', ts: 8 },
  ]);
});
