import { useOpenDestination } from '../../navigation/destinationContext';
import { Box, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { KitButton } from '../../ui/kit/Button';
import { PageNav, PageNavContent, PageNavHeader } from '../../ui/page/Page';
import { NavCategory, NavEmptyLayout } from '../../ui/nav/NavItem';
import { RoomNavItem } from '../room-nav/RoomNavItem';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../matrix/hooks/useRoomsNotificationPreferences';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { RecentlyOpenedNavCategory } from '../threads/RecentlyOpenedNavCategory';
import { MarkRoomsReadMenuItem } from '../../notifications/MarkRoomsReadMenuItem';
import { MenuGroup } from '../../ui/MenuEntry';
import { getDirectRoomPath } from '../../routes/pathUtils';
import { NavOptionsMenu } from '../../ui/nav/NavOptionsMenu';
import { useDirectRooms } from './useDirectRooms';
import { useRoomListShortcuts } from '../useRoomListShortcuts';

/** The Direct Messages navigation: joined direct rooms by latest activity. */
export function Direct() {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const openDestination = useOpenDestination();
  const dmRooms = useDirectRooms();
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const activeRoomId = useSelectedRoom();
  useRoomListShortcuts(
    dmRooms.map((room) => room.roomId),
    activeRoomId,
    (roomId) => getDirectRoomPath(getCanonicalAliasOrRoomId(client, roomId))
  );

  return (
    <PageNav label={t('nav.directMessages')}>
      <PageNavContent
        header={
          <PageNavHeader>
            <Box gap="300" grow="Yes" alignItems="Center">
              <Box grow="Yes">
                <Text as="h2" truncate size="H4">
                  {t('nav.directMessages')}
                </Text>
              </Box>
              <NavOptionsMenu label={t('featureUi.directNav.options')}>
                {(close) => (
                  <MenuGroup>
                    <MarkRoomsReadMenuItem
                      roomIds={dmRooms.map((room) => room.roomId)}
                      onClose={close}
                    />
                  </MenuGroup>
                )}
              </NavOptionsMenu>
            </Box>
          </PageNavHeader>
        }
      >
        {dmRooms.length === 0 ? (
          <NavEmptyLayout
            icon={<Icon size="600" src={Icons.Mention} />}
            title={
              <Text size="H5" align="Center">
                {t('nav.noDirectMessages')}
              </Text>
            }
            content={
              <Text size="T300" align="Center">
                {t('nav.noDirectMessagesDescription')}
              </Text>
            }
            options={
              <KitButton
                fill="Solid"
                onClick={() => openDestination({ destination: 'page/direct-create' })}
              >
                <Text as="span" size="B300" truncate>
                  {t('nav.directMessage')}
                </Text>
              </KitButton>
            }
          />
        ) : (
          <NavCategory>
            {dmRooms.map((room) => (
              <RoomNavItem
                key={room.roomId}
                room={room}
                selected={activeRoomId === room.roomId}
                linkPath={getDirectRoomPath(getCanonicalAliasOrRoomId(client, room.roomId))}
                notificationMode={getRoomNotificationMode(notificationPreferences, room.roomId)}
                direct
                showAvatar
              />
            ))}
          </NavCategory>
        )}
      </PageNavContent>
      <RecentlyOpenedNavCategory />
    </PageNav>
  );
}
