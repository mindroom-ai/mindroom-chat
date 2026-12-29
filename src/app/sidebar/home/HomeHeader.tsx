import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { NavOptionsMenu } from '../../ui/nav/NavOptionsMenu';
import { PageNavHeader } from '../../ui/page/Page';
import { HomeOptionsAction } from './HomeSections.css';
import { HOME_MENU_WIDTH, HomeMenu, useHomeMenuRoomIds } from './HomeMenu';

/** Home sidebar header and global controls for the room lists and hidden rail pages. */
export function HomeHeader() {
  const { t } = useTranslation();
  const roomIds = useHomeMenuRoomIds();
  return (
    <PageNavHeader>
      <Box gap="300" grow="Yes" alignItems="Center">
        <NavOptionsMenu
          label={t('featureUi.homeNav.options')}
          width={HOME_MENU_WIDTH}
          menuRole="menu"
          buttonClassName={HomeOptionsAction}
          contextTarget={(trigger) => (
            <Box grow="Yes" {...trigger}>
              <Text as="h2" truncate size="H5" tabIndex={0}>
                {t('nav.home')}
              </Text>
            </Box>
          )}
        >
          {(close) => <HomeMenu roomIds={roomIds} onClose={close} />}
        </NavOptionsMenu>
      </Box>
    </PageNavHeader>
  );
}
