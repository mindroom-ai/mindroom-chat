import type { Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../matrix/hooks/useRoomsNotificationPreferences';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { type ReadRoomActivity, getRoomActivityTimestamp } from '../room-nav/roomActivity';
import { RoomNavItem } from '../room-nav/RoomNavItem';
import type { RenderedSpaceRoomSection } from './spaceSectionHelpers';

type RoomPath = (roomIdOrAlias: string) => string;

export function useSpaceRoomRowProps(roomPath: RoomPath, spaceId?: string) {
  const client = useMatrixClient();
  const preferences = useRoomsNotificationPreferencesContext();
  return (
    room: Room,
    selected: boolean,
    showTimes: boolean,
    readActivity: ReadRoomActivity = getRoomActivityTimestamp
  ) => ({
    room,
    selected,
    linkPath: roomPath(getCanonicalAliasOrRoomId(client, room.roomId)),
    notificationMode: getRoomNotificationMode(preferences, room.roomId),
    spaceId,
    activityTimestamp: showTimes ? readActivity(room) || undefined : undefined,
  });
}

/** Keep a collapsed group's active room visible without mounting a sortable row or drop target. */
export function RetainedSpaceRoomRow({
  room,
  owner,
  roomPath,
  spaceId,
}: {
  room: Room;
  owner: RenderedSpaceRoomSection | undefined;
  roomPath: RoomPath;
  spaceId?: string;
}) {
  const rowProps = useSpaceRoomRowProps(roomPath, spaceId);
  if (!owner) return null;
  const subRoom = !owner.orderedTop.includes(room.roomId);
  return (
    <RoomNavItem
      {...rowProps(room, true, owner.showTimes, owner.readActivity)}
      subRoom={subRoom}
      removeFromSpaceId={subRoom ? undefined : owner.spaceId}
    />
  );
}
