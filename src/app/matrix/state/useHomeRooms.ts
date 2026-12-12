import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { useMatrixClient } from '../hooks/useMatrixClient';
import { allRoomsAtom } from './roomList';
import { mDirectAtom } from './mDirectList';
import { navigationRoomsAtom } from './archivedRooms';
import { isEmojiRoom, isSpace } from '../room';
import { mergeSearchRoomSources } from './useSpaceSearchRooms';

/** Joins room ID lists in order, keeping the first occurrence of each ID. */
export const mergeHomeSearchRoomSources = mergeSearchRoomSources;

/** Whether `roomId` is a regular chat room (not a DM, space, or server emoji room). */
export const isOrdinaryRoom = (
  client: MatrixClient,
  roomId: string,
  directRoomIds: ReadonlySet<string>
): boolean => {
  if (directRoomIds.has(roomId)) return false;
  const room = client.getRoom(roomId);
  return !isSpace(room) && !isEmojiRoom(room);
};

/** Ordinary rooms, both unspaced and inside spaces. */
export const getOrdinaryRooms = (
  client: MatrixClient,
  roomIds: string[],
  directRoomIds: ReadonlySet<string>
): string[] => roomIds.filter((roomId) => isOrdinaryRoom(client, roomId, directRoomIds));

/**
 * The Home rail badge and Mark as Read cover every visible ordinary room. Space shortcuts
 * are optional views of the same rooms, not owners of their unread coverage.
 */
export const useHomeRooms = (): string[] => {
  const client = useMatrixClient();
  const listed = useAtomValue(navigationRoomsAtom);
  const directRoomIds = useAtomValue(mDirectAtom);
  return useMemo(
    () => getOrdinaryRooms(client, listed, directRoomIds),
    [client, listed, directRoomIds]
  );
};

/** Room IDs message search covers from Home: every ordinary room, including archived and SDK-cached ones. */
export const useHomeSearchRooms = (): string[] => {
  const client = useMatrixClient();
  const rooms = useAtomValue(allRoomsAtom);
  const directRoomIds = useAtomValue(mDirectAtom);
  return useMemo(() => {
    const sdkRooms = client.getRooms().map((room) => room.roomId);
    return getOrdinaryRooms(client, mergeHomeSearchRoomSources(rooms, sdkRooms), directRoomIds);
  }, [client, rooms, directRoomIds]);
};
