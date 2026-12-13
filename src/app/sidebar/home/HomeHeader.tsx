import { Box, Line, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { MarkRoomsReadMenuItem } from '../../notifications/MarkRoomsReadMenuItem';
import { MenuGroup } from '../../ui/MenuEntry';
import { NavOptionsMenu } from '../../ui/nav/NavOptionsMenu';
import { PageNavHeader } from '../../ui/page/Page';
import type { RoomOrder } from '../room-nav/roomOrder';
import { RoomSortMenuContent } from '../room-nav/RoomSortMenuContent';
import { ListChrome, ListHeaderAction } from '../ListNavigation.css';
import { HiddenRailPages } from './HiddenRailPages';
import { MacAppMenuEntry } from './MacAppMenuEntry';

export type HomeHeaderProps = {
  roomIds: string[];
  sort?: Pick<RoomOrder, 'mode' | 'showTimes' | 'hasSavedOrder' | 'setMode' | 'setShowTimes'>;
};

/** Home sidebar header and options: sort rooms, mark as read, and reach hidden rail pages. */
export function HomeHeader({ roomIds, sort }: HomeHeaderProps) {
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
              {sort && (
                <>
                  <RoomSortMenuContent
                    mode={sort.mode}
                    showTimes={sort.showTimes}
                    hasSavedOrder={sort.hasSavedOrder}
                    onModeChange={sort.setMode}
                    onShowTimesChange={sort.setShowTimes}
                    onClose={close}
                  />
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
