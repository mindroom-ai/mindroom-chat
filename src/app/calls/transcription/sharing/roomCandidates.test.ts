import { MatrixEvent } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { listShareRooms, matchesRoomQuery } from './roomCandidates';
import {
  FIRST,
  ME,
  SECOND,
  SOURCE,
  encryptRoom,
  makeClient,
  makeRoom,
  seedState,
} from './testFixtures';

describe('share destinations', () => {
  it('filters SDK spaces, emoji rooms, tombstones, archives, nonmembers, and rooms without send permission', () => {
    const mx = makeClient();
    const make = (id: string) => makeRoom(mx, `!${id}:example.org`, id);
    const source = makeRoom(mx, SOURCE, 'Current source');
    const space = make('space');
    seedState(space, 'm.room.create', { type: 'm.space' });
    const sdkSpace = make('sdk-space');
    vi.spyOn(sdkSpace, 'isSpaceRoom').mockReturnValue(true);
    const emoji = make('emoji');
    seedState(emoji, 'm.room.create', { type: 'io.mindroom.emoji' });
    const replaced = make('replaced');
    seedState(replaced, 'm.room.tombstone', { replacement_room: SOURCE });
    const invited = make('invited');
    invited.updateMyMembership('invite');
    const readOnly = make('read-only');
    seedState(readOnly, 'm.room.power_levels', { events: { 'm.room.message': 40 } });
    const archive = make('archived');
    vi.spyOn(archive, 'getAccountData').mockReturnValue(
      new MatrixEvent({ content: { archived: true } })
    );
    const ids = [source, space, sdkSpace, emoji, replaced, invited, readOnly, archive].map(
      ({ roomId }) => roomId
    );
    expect(
      listShareRooms(mx, [...ids, '!missing:example.org'], new Set(), [], ME, {
        roomId: SOURCE,
        encrypted: false,
      })
    ).toEqual([
      {
        roomId: SOURCE,
        name: 'Current source',
        direct: false,
        encrypted: false,
        blockedByE2ee: false,
        isSourceRoom: true,
      },
    ]);
  });

  it('sorts by visit then activity, marks DMs and E2EE, and searches by name without changing policy', () => {
    const mx = makeClient();
    const source = makeRoom(mx, SOURCE, 'Source');
    const recent = makeRoom(mx, FIRST, 'Other team');
    const dm = makeRoom(mx, SECOND, 'Team contact');
    encryptRoom(source);
    encryptRoom(dm);
    vi.spyOn(source, 'getLastActiveTimestamp').mockReturnValue(5);
    vi.spyOn(dm, 'getLastActiveTimestamp').mockReturnValue(10);
    const rooms = listShareRooms(
      mx,
      [SOURCE, FIRST, SECOND, FIRST],
      new Set([SECOND]),
      [FIRST],
      ME,
      { roomId: SOURCE, encrypted: true }
    );
    expect(rooms.map(({ roomId }) => roomId)).toEqual([FIRST, SECOND, SOURCE]);
    expect(rooms.filter((room) => matchesRoomQuery(room, ' TEAM '))).toEqual([
      {
        roomId: recent.roomId,
        name: recent.name,
        direct: false,
        encrypted: false,
        blockedByE2ee: true,
        isSourceRoom: false,
      },
      {
        roomId: dm.roomId,
        name: dm.name,
        direct: true,
        encrypted: true,
        blockedByE2ee: false,
        isSourceRoom: false,
      },
    ]);
    expect(rooms.filter((room) => matchesRoomQuery(room, 'missing'))).toEqual([]);
  });

  it('disambiguates duplicate names before search, preferring unique canonical aliases', () => {
    const mx = makeClient();
    const first = makeRoom(mx, FIRST, 'General');
    const second = makeRoom(mx, SECOND, 'General');
    const alias = '#desk:example.org';
    seedState(first, 'm.room.canonical_alias', { alias });
    const list = () =>
      listShareRooms(mx, [FIRST, SECOND], new Set(), [FIRST, SECOND], ME, {
        roomId: SOURCE,
        encrypted: false,
      });
    const rooms = list();
    expect(rooms.map(({ disambiguator }) => disambiguator)).toEqual([alias, SECOND]);
    expect(rooms.filter((room) => matchesRoomQuery(room, '#desk'))).toMatchObject([
      { roomId: FIRST, disambiguator: alias },
    ]);
    expect(rooms.filter((room) => matchesRoomQuery(room, SECOND))).toMatchObject([
      { roomId: SECOND, disambiguator: SECOND },
    ]);
    seedState(second, 'm.room.canonical_alias', { alias });
    expect(list().map(({ disambiguator }) => disambiguator)).toEqual([FIRST, SECOND]);
  });
});
