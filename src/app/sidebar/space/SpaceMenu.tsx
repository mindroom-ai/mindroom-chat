import { useState } from 'react';
import { Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { Room } from 'matrix-js-sdk';
import { copyToClipboard } from '../../lib/dom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { useVisibleRooms } from '../../matrix/state/archivedRooms';
import { useSpaceNavigationRooms } from '../../matrix/state/useSpaceSearchRooms';
import { useOpenRoomSettings } from '../../navigation/useRoomSettingsState';
import { MarkRoomsReadMenuItem } from '../../notifications/MarkRoomsReadMenuItem';
import { getSpaceLobbyPath } from '../../routes/pathUtils';
import { removeSpaceChild } from '../../spaces/lobby/spaceChildren';
import {
  getSpaceShareLink,
  SpaceAddMenuEntries,
  type SpaceQuickDialogHandlers,
  SpaceRailShortcutMenuEntry,
  useSpaceQuickPermissions,
} from '../../spaces/SpaceActions';
import { SpaceOpeningPageMenu } from '../../spaces/SpaceOpeningPageMenu';
import { CollapsibleMenuChoices } from '../../ui/CollapsibleMenuChoices';
import { revealDirectionControls } from '../../ui/directional';
import { Line } from '../../ui/glass/GlassPrimitives';
import { MenuEntry, MenuGroup, MenuSwitchEntry } from '../../ui/MenuEntry';
import { useRoomOrders } from '../room-nav/roomOrder';
import { RoomSortDisclosure } from '../room-nav/RoomSortMenuContent';
import type { SpaceSortOptions } from './spaceSectionHelpers';

type Disclosure = 'add' | 'open' | 'sort';

function RemoveFromParentMenuEntry({
  spaceId,
  parentSpace,
  onClose,
}: {
  spaceId: string;
  parentSpace: Room;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const { canAdd } = useSpaceQuickPermissions(parentSpace);
  const name = useRoomName(parentSpace);
  if (!canAdd) return null;
  return (
    <MenuEntry
      label={t('featureUi.subRooms.takeOff', { name: revealDirectionControls(name) })}
      icon={Icons.Delete}
      critical
      onSelect={() => {
        onClose();
        void removeSpaceChild(client, parentSpace.roomId, spaceId);
      }}
    />
  );
}

/** Shared by the rail, tree sections, and focused space header. Dialogs live with the caller. */
export function SpaceMenu({
  space,
  sort,
  dialogs,
  onClose,
  parentSpace,
}: {
  space: Room;
  sort: SpaceSortOptions;
  dialogs: SpaceQuickDialogHandlers;
  onClose: () => void;
  parentSpace?: Room;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const navigate = useNavigate();
  const openSpaceSettings = useOpenRoomSettings();
  const permissions = useSpaceQuickPermissions(space);
  const readRoomIds = useVisibleRooms(useSpaceNavigationRooms(space.roomId));
  const { showTimes, setShowTimes } = useRoomOrders();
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
        <MenuSwitchEntry
          label={t('featureUi.roomOrder.showActivityTimes')}
          icon={Icons.Clock}
          checked={showTimes}
          onToggle={() => setShowTimes(!showTimes)}
        />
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
      </MenuGroup>
      <Line size="300" />
      <MenuGroup>
        {parentSpace && (
          <RemoveFromParentMenuEntry
            spaceId={space.roomId}
            parentSpace={parentSpace}
            onClose={onClose}
          />
        )}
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
