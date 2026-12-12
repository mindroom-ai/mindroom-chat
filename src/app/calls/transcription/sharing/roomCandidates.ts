import type { MatrixClient, Room } from 'matrix-js-sdk';
import { canSendMessageInRoom, isEmojiRoom, isSpace } from '../../../matrix/room';
import { isRoomArchived } from '../../../matrix/state/archivedRooms';
import { isJoined } from '../../../matrix/state/roomList';

export type ShareRoomCandidate = {
  roomId: string;
  name: string;
  disambiguator?: string;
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

export const isBlockedByE2ee = (sourceEncrypted: boolean, destinationEncrypted: boolean): boolean =>
  sourceEncrypted && !destinationEncrypted;

export const matchesRoomQuery = ({ name, disambiguator }: ShareRoomCandidate, query: string) => {
  const search = query.trim().toLowerCase();
  return name.toLowerCase().includes(search) || !!disambiguator?.toLowerCase().includes(search);
};

/** Recent destinations in visit order, then the rest by activity. Never preselect a room. */
export const listShareRooms = (
  mx: Pick<MatrixClient, 'getRoom'>,
  roomIds: readonly string[],
  directIds: ReadonlySet<string>,
  recentRoomIds: readonly string[],
  userId: string,
  source: { roomId: string; encrypted: boolean }
): ShareRoomCandidate[] => {
  const rank = new Map(recentRoomIds.map((id, index) => [id, index]));
  const nameCounts = new Map<string, number>();
  const aliasCounts = new Map<string, number>();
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
        blockedByE2ee: isBlockedByE2ee(source.encrypted, encrypted),
        isSourceRoom: roomId === source.roomId,
      };
      const alias = room.getCanonicalAlias();
      nameCounts.set(room.name, (nameCounts.get(room.name) ?? 0) + 1);
      if (alias) aliasCounts.set(alias, (aliasCounts.get(alias) ?? 0) + 1);
      return [{ candidate, activity: room.getLastActiveTimestamp(), alias }];
    })
    .sort(
      (a, b) =>
        (rank.get(a.candidate.roomId) ?? recentRoomIds.length) -
          (rank.get(b.candidate.roomId) ?? recentRoomIds.length) ||
        b.activity - a.activity ||
        a.candidate.name.localeCompare(b.candidate.name)
    )
    .map(({ candidate, alias }) =>
      nameCounts.get(candidate.name) === 1
        ? candidate
        : {
            ...candidate,
            disambiguator: alias && aliasCounts.get(alias) === 1 ? alias : candidate.roomId,
          }
    );
};
