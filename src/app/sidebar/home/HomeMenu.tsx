import { useMemo } from 'react';
import { Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { useHomeRooms } from '../../matrix/state/useHomeRooms';
import { MarkRoomsReadMenuItem } from '../../notifications/MarkRoomsReadMenuItem';
import { useRailButtons } from '../../settings/railButtons';
import { Line } from '../../ui/glass/GlassPrimitives';
import { MenuGroup, MenuSwitchEntry } from '../../ui/MenuEntry';
import { useDirectRoomIds } from '../direct/useDirectRooms';
import { useRoomOrders } from '../room-nav/roomOrder';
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
  const { t } = useTranslation();
  const { showTimes, setShowTimes } = useRoomOrders();
  return (
    <>
      <MenuGroup>
        <MarkRoomsReadMenuItem roomIds={roomIds} onClose={onClose} />
      </MenuGroup>
      <Line variant="Surface" size="300" />
      <MenuGroup>
        <MenuSwitchEntry
          label={t('featureUi.roomOrder.showActivityTimes')}
          icon={Icons.Clock}
          checked={showTimes}
          onToggle={() => setShowTimes(!showTimes)}
        />
      </MenuGroup>
      <HiddenRailPages onClose={onClose} onOpenSection={onOpenSection} />
      <MacAppMenuEntry onClose={onClose} />
    </>
  );
}
