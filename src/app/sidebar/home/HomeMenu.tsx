import { useMemo } from 'react';
import { useHomeRooms } from '../../matrix/state/useHomeRooms';
import { MarkRoomsReadMenuItem } from '../../notifications/MarkRoomsReadMenuItem';
import { useRailButtons } from '../../settings/railButtons';
import { Line } from '../../ui/glass/GlassPrimitives';
import { MenuGroup } from '../../ui/MenuEntry';
import { useDirectRoomIds } from '../direct/useDirectRooms';
import { ActivityTimesMenuEntry } from '../room-nav/RoomSortMenuContent';
import { HiddenRailPages } from './HiddenRailPages';
import { MacAppMenuEntry } from './MacAppMenuEntry';

export const HOME_MENU_WIDTH = 256;

export function useHomeMenuRoomIds(): string[] {
  const { direct } = useRailButtons();
  const rooms = useHomeRooms();
  const dms = useDirectRoomIds();
  return useMemo(() => (direct ? rooms : [...rooms, ...dms]), [direct, rooms, dms]);
}

export function HomeMenu({
  roomIds,
  onClose,
  onOpenSection,
}: {
  roomIds: string[];
  onClose: () => void;
  onOpenSection?: () => void;
}) {
  return (
    <>
      <MenuGroup>
        <MarkRoomsReadMenuItem roomIds={roomIds} onClose={onClose} />
      </MenuGroup>
      <Line variant="Surface" size="300" />
      <MenuGroup>
        <ActivityTimesMenuEntry />
      </MenuGroup>
      <HiddenRailPages onClose={onClose} onOpenSection={onOpenSection} />
      <MacAppMenuEntry onClose={onClose} />
    </>
  );
}
