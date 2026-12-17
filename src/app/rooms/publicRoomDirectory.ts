import { JoinRule, RoomType, type IPublicRoomsChunkRoom, type MatrixClient } from 'matrix-js-sdk';
import { mxcUrlToHttp } from '../matrix/mediaUrl';

export const isDirectorySpace = (room: IPublicRoomsChunkRoom): boolean =>
  room.room_type === RoomType.Space;

/**
 * The listing shared by the Explore card and Join row. The directory confirms the room ID and
 * treats a missing join rule as public. Each surface chooses its own join address and name
 * fallback; the alias and any via servers are not inferred from this display data.
 */
export const readDirectoryRoomListing = (
  client: Pick<MatrixClient, 'getHomeserverUrl' | 'mxcUrlToHttp'>,
  useAuthentication: boolean,
  room: IPublicRoomsChunkRoom
) => ({
  roomId: room.room_id,
  name: room.name,
  topic: room.topic,
  avatarUrl: room.avatar_url
    ? (mxcUrlToHttp(client, room.avatar_url, useAuthentication, 96, 96, 'crop') ?? undefined)
    : undefined,
  memberCount: room.num_joined_members,
  joinRule: room.join_rule ?? JoinRule.Public,
});

/**
 * The rooms (not spaces, which Explore lists) whose name, address or topic contains the search
 * text, ignoring case. The whole text has to match, as the server's own search does, so the
 * list narrows the same way before and after the server answers.
 */
export const filterDirectoryChatRooms = (
  rooms: readonly IPublicRoomsChunkRoom[],
  search: string
): IPublicRoomsChunkRoom[] => {
  const needle = search.trim().toLocaleLowerCase();
  return rooms.filter((room) => {
    if (isDirectorySpace(room)) return false;
    if (!needle) return true;
    const haystack = [room.name, room.canonical_alias, room.topic, ...(room.aliases ?? [])];
    return haystack.some((text) => !!text && text.toLocaleLowerCase().includes(needle));
  });
};
