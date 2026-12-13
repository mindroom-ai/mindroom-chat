import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { Line } from '../../ui/glass/GlassPrimitives';
import { MarkRoomsReadMenuItem } from '../../notifications/MarkRoomsReadMenuItem';
import { MenuGroup, MenuSwitchEntry } from '../../ui/MenuEntry';
import { NavOptionsMenu } from '../../ui/nav/NavOptionsMenu';
import { PageNavHeader } from '../../ui/page/Page';
import type { RoomOrder } from '../room-nav/roomOrder';
import { ListChrome, ListHeaderAction } from '../ListNavigation.css';
import { HiddenRailPages } from './HiddenRailPages';
import { MacAppMenuEntry } from './MacAppMenuEntry';

export type HomeHeaderProps = {
  roomIds: string[];
  activityTimes?: Pick<RoomOrder, 'showTimes' | 'setShowTimes'>;
};

/** Home sidebar header and global controls for the room lists and hidden rail pages. */
export function HomeHeader({ roomIds, activityTimes }: HomeHeaderProps) {
  const { t } = useTranslation();
  return (
    <PageNavHeader className={ListChrome}>
      <Box gap="300" grow="Yes" alignItems="Center">
        <Box grow="Yes">
          <Text as="h2" truncate size="H5">
            {t('nav.home')}
          </Text>
        </Box>
        <NavOptionsMenu
          label={t('featureUi.homeNav.options')}
          width={220}
          menuRole="menu"
          buttonClassName={ListHeaderAction}
        >
          {(close) => (
            <>
              {activityTimes && (
                <>
                  <MenuGroup>
                    <MenuSwitchEntry
                      label={t('featureUi.roomOrder.showActivityTimes')}
                      checked={activityTimes.showTimes}
                      onToggle={() => activityTimes.setShowTimes(!activityTimes.showTimes)}
                    />
                  </MenuGroup>
                  <Line size="300" />
                </>
              )}
              <MenuGroup>
                <MarkRoomsReadMenuItem roomIds={roomIds} onClose={close} />
              </MenuGroup>
              <HiddenRailPages onClose={close} />
              <MacAppMenuEntry onClose={close} />
            </>
          )}
        </NavOptionsMenu>
      </Box>
    </PageNavHeader>
  );
}
