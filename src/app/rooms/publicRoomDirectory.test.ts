import { JoinRule, type IPublicRoomsChunkRoom } from 'matrix-js-sdk';
import { describe, expect, it, vi } from 'vitest';
import { filterDirectoryChatRooms, readDirectoryRoomListing } from './publicRoomDirectory';

const room = (
  fields: Partial<IPublicRoomsChunkRoom> & { room_id: string }
): IPublicRoomsChunkRoom => ({
  num_joined_members: 1,
  world_readable: false,
  guest_can_join: false,
  ...fields,
});

const ROOMS: IPublicRoomsChunkRoom[] = [
  room({ room_id: '!a:x', name: 'Design Crew', topic: 'Sketches and reviews' }),
  room({ room_id: '!b:x', name: 'Lounge', canonical_alias: '#hangout:x' }),
  room({ room_id: '!c:x', name: 'Release notes', aliases: ['#changelog:x'] }),
  room({ room_id: '!d:x', name: 'Design space', room_type: 'm.space' }),
];

const ids = (rooms: IPublicRoomsChunkRoom[]) => rooms.map((entry) => entry.room_id);

describe('filterDirectoryChatRooms', () => {
  it('lists every room but no spaces when there is no search text', () => {
    expect(ids(filterDirectoryChatRooms(ROOMS, ''))).toEqual(['!a:x', '!b:x', '!c:x']);
    expect(ids(filterDirectoryChatRooms(ROOMS, '   '))).toEqual(['!a:x', '!b:x', '!c:x']);
  });

  it('matches the name, the addresses and the topic, ignoring case', () => {
    expect(ids(filterDirectoryChatRooms(ROOMS, 'design'))).toEqual(['!a:x']);
    expect(ids(filterDirectoryChatRooms(ROOMS, 'HANGOUT'))).toEqual(['!b:x']);
    expect(ids(filterDirectoryChatRooms(ROOMS, 'changelog'))).toEqual(['!c:x']);
    expect(ids(filterDirectoryChatRooms(ROOMS, ' reviews '))).toEqual(['!a:x']);
  });

  it('matches the whole text, the way the server searches', () => {
    expect(ids(filterDirectoryChatRooms(ROOMS, 'design crew'))).toEqual(['!a:x']);
    expect(ids(filterDirectoryChatRooms(ROOMS, 'crew design'))).toEqual([]);
    expect(ids(filterDirectoryChatRooms(ROOMS, 'nothing like it'))).toEqual([]);
  });
});

describe('readDirectoryRoomListing', () => {
  const makeClient = () => ({
    getHomeserverUrl: () => 'https://example.org/matrix',
    mxcUrlToHttp: vi.fn(
      () => 'https://example.org/_matrix/client/v1/media/thumbnail/example.org/id'
    ),
  });

  it('keeps the confirmed room ID, metadata and advertised knock rule', () => {
    const client = makeClient();
    const listing = readDirectoryRoomListing(
      client,
      true,
      room({
        room_id: '!confirmed:x',
        canonical_alias: '#display:x',
        name: 'Lounge',
        avatar_url: 'mxc://example.org/id',
        topic: 'How are you?',
        num_joined_members: 7,
        join_rule: JoinRule.Knock,
      })
    );
    expect(listing).toEqual({
      roomId: '!confirmed:x',
      name: 'Lounge',
      avatarUrl: 'https://example.org/matrix/_matrix/client/v1/media/thumbnail/example.org/id',
      topic: 'How are you?',
      memberCount: 7,
      joinRule: JoinRule.Knock,
    });
    expect(client.mxcUrlToHttp).toHaveBeenCalledWith(
      'mxc://example.org/id',
      96,
      96,
      'crop',
      undefined,
      undefined,
      true
    );
  });

  it('defaults a missing join rule to public without a media request or a display fallback', () => {
    const client = makeClient();
    expect(readDirectoryRoomListing(client, false, room({ room_id: '!bare:x' }))).toEqual({
      roomId: '!bare:x',
      name: undefined,
      topic: undefined,
      avatarUrl: undefined,
      memberCount: 1,
      joinRule: JoinRule.Public,
    });
    expect(client.mxcUrlToHttp).not.toHaveBeenCalled();
  });
});
