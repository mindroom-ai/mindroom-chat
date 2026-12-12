import type { MatrixClient, Room } from 'matrix-js-sdk';
import { canSendMessageInRoom, isEmojiRoom, isSpace } from '../../../matrix/room';
import { isRoomArchived } from '../../../matrix/state/archivedRooms';
import { isJoined } from '../../../matrix/state/roomList';

export type ShareRoomCandidate = {
  roomId: string;
  name: string;
  direct: boolean;
  encrypted: boolean;
  blockedByE2ee: boolean;
  isSourceRoom: boolean;
};

export const isShareDestination = (room: Room, userId: string): boolean =>
  isJoined(room) &&
  !room.isSpaceRoom() &&
  !isSpace(room) &&
  !isEmojiRoom(room) &&
  !isRoomArchived(room.getAccountData('io.mindroom.archived')?.getContent()) &&
  canSendMessageInRoom(room, userId);

export const matchesRoomQuery = (room: ShareRoomCandidate, query: string): boolean =>
  room.name.toLowerCase().includes(query.trim().toLowerCase());

/** Recent destinations in visit order, then the rest by activity. Never preselect a room. */
export const listShareRooms = (
  mx: Pick<MatrixClient, 'getRoom'>,
  roomIds: readonly string[],
  directIds: ReadonlySet<string>,
  recentRoomIds: readonly string[],
  userId: string,
  source: { roomId: string; encrypted: boolean },
  query: string
): ShareRoomCandidate[] => {
  const rank = new Map(recentRoomIds.map((id, index) => [id, index]));
  return [...new Set(roomIds)]
    .flatMap((roomId) => {
      const room = mx.getRoom(roomId);
      if (!room || !isShareDestination(room, userId)) return [];
      const encrypted = room.hasEncryptionStateEvent();
      const candidate: ShareRoomCandidate = {
        roomId,
        name: room.name,
        direct: directIds.has(roomId),
        encrypted,
        blockedByE2ee: source.encrypted && !encrypted,
        isSourceRoom: roomId === source.roomId,
      };
      return matchesRoomQuery(candidate, query)
        ? [{ candidate, activity: room.getLastActiveTimestamp() }]
        : [];
    })
    .sort(
      (a, b) =>
        (rank.get(a.candidate.roomId) ?? recentRoomIds.length) -
          (rank.get(b.candidate.roomId) ?? recentRoomIds.length) ||
        b.activity - a.activity ||
        a.candidate.name.localeCompare(b.candidate.name)
    )
    .map(({ candidate }) => candidate);
};
