import { type ReactNode, useState } from 'react';
import { Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { Room } from 'matrix-js-sdk';
import { copyToClipboard } from '../../lib/dom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { useVisibleRooms } from '../../matrix/state/archivedRooms';
import { useSpaceNavigationRooms } from '../../matrix/state/useSpaceSearchRooms';
import { useOpenRoomSettings } from '../../navigation/useRoomSettingsState';
import { MarkRoomsReadMenuItem } from '../../notifications/MarkRoomsReadMenuItem';
import { getSpaceLobbyPath } from '../../routes/pathUtils';
import {
  getSpaceShareLink,
  SpaceAddMenuEntries,
  type SpaceQuickDialogHandlers,
  SpaceRailShortcutMenuEntry,
  useSpaceQuickPermissions,
} from '../../spaces/SpaceActions';
import { SpaceOpeningPageMenu } from '../../spaces/SpaceOpeningPageMenu';
import { CollapsibleMenuChoices } from '../../ui/CollapsibleMenuChoices';
import { Line } from '../../ui/glass/GlassPrimitives';
import { MenuEntry, MenuGroup } from '../../ui/MenuEntry';
import {
  ActivityTimesMenuEntry,
  RoomSortDisclosure,
  type RoomSortOptions,
} from '../room-nav/RoomSortMenuContent';

export const SPACE_MENU_WIDTH = 300;

type Disclosure = 'add' | 'open' | 'sort';

/** Shared by the rail, tree sections, and focused space header. Dialogs live with the caller. */
export function SpaceMenu({
  space,
  sort,
  dialogs,
  onClose,
  suggestedListing,
  removeListing,
}: {
  space: Room;
  sort: RoomSortOptions;
  dialogs: SpaceQuickDialogHandlers;
  onClose: () => void;
  suggestedListing?: ReactNode;
  removeListing?: ReactNode;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const navigate = useNavigate();
  const openSpaceSettings = useOpenRoomSettings();
  const permissions = useSpaceQuickPermissions(space);
  const readRoomIds = useVisibleRooms(useSpaceNavigationRooms(space.roomId));
  const [openDisclosure, setOpenDisclosure] = useState<Disclosure | null>(null);
  const disclosure = (kind: Disclosure) => ({
    expanded: openDisclosure === kind,
    onExpandedChange: (expanded: boolean) => setOpenDisclosure(expanded ? kind : null),
  });

  return (
    <>
      <MenuGroup>
        <MarkRoomsReadMenuItem roomIds={readRoomIds} onClose={onClose} />
        <MenuEntry
          label={t('sharedUi.space.overview')}
          icon={Icons.Category}
          onSelect={() => {
            onClose();
            void navigate(getSpaceLobbyPath(getCanonicalAliasOrRoomId(client, space.roomId)));
          }}
        />
      </MenuGroup>
      <Line size="300" />
      <MenuGroup>
        {permissions.canAdd && (
          <CollapsibleMenuChoices
            label={t('featureUi.spaceNav.addToSpaceMenu')}
            icon={Icons.Plus}
            {...disclosure('add')}
          >
            <SpaceAddMenuEntries
              spaceId={space.roomId}
              onClose={onClose}
              onAddRooms={dialogs.openAddRooms}
              onAddSpaces={dialogs.openAddSpaces}
            />
          </CollapsibleMenuChoices>
        )}
        {permissions.canInvite && (
          <MenuEntry
            label={t('sharedUi.space.invite')}
            icon={Icons.UserPlus}
            onSelect={() => {
              onClose();
              dialogs.openInvite();
            }}
          />
        )}
        <MenuEntry
          label={t('sharedUi.space.copyLink')}
          icon={Icons.Link}
          onSelect={() => {
            onClose();
            void copyToClipboard(getSpaceShareLink(client, space));
          }}
        />
      </MenuGroup>
      <Line size="300" />
      <MenuGroup>
        <SpaceOpeningPageMenu
          spaceId={space.roomId}
          icon={Icons.ArrowGoRight}
          directional
          {...disclosure('open')}
        />
        <RoomSortDisclosure {...sort} {...disclosure('sort')} icon={Icons.Sort} onClose={onClose} />
        <ActivityTimesMenuEntry />
      </MenuGroup>
      <Line size="300" />
      <MenuGroup>
        <SpaceRailShortcutMenuEntry spaceId={space.roomId} onClose={onClose} />
        <MenuEntry
          label={t('featureUi.lobby.lobbyHeader.spaceSettings')}
          icon={Icons.Setting}
          onSelect={() => {
            onClose();
            openSpaceSettings(space.roomId);
          }}
        />
        {suggestedListing}
      </MenuGroup>
      <Line size="300" />
      <MenuGroup>
        {removeListing}
        <MenuEntry
          label={t('sharedUi.space.leaveSpace')}
          icon={Icons.ArrowGoLeft}
          directional
          critical
          onSelect={() => {
            onClose();
            dialogs.openLeave();
          }}
        />
      </MenuGroup>
    </>
  );
}
