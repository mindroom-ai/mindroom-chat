import { Room } from 'matrix-js-sdk';
import { Membership } from '../matrix/types/room';

type RoutedRoom = Pick<Room, 'roomId' | 'getMyMembership'>;

export const isJoinedRoom = (room: RoutedRoom | null | undefined): boolean =>
  room?.getMyMembership() === Membership.Join;

export const canRenderRoutedRoom = (
  room: RoutedRoom | null | undefined,
  routedRoomIds: string[]
): boolean => !!room && (routedRoomIds.includes(room.roomId) || isJoinedRoom(room));

/** Wait for missing rooms, but let a cached room supply a preview even while offline. */
export const shouldDeferRoomRouteFallback = ({
  hasCompletedInitialSync,
  isResolvingAlias,
  room,
}: {
  hasCompletedInitialSync: boolean;
  isResolvingAlias: boolean;
  room: RoutedRoom | null | undefined;
}): boolean => isResolvingAlias || (!hasCompletedInitialSync && !room);
