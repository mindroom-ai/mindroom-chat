import { Icons } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { revealDirectionControls } from '../../ui/directional';
import { MenuEntry } from '../../ui/MenuEntry';
import { useSpaceQuickPermissions } from '../SpaceActions';
import { removeSpaceChild, setSpaceChildSuggested } from './spaceChildren';

export function RemoveSpaceListingEntry({
  parent,
  roomId,
  onClose,
}: {
  parent: Room;
  roomId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const name = useRoomName(parent);
  const { canAdd } = useSpaceQuickPermissions(parent);
  if (!canAdd) return null;
  return (
    <MenuEntry
      label={t('featureUi.subRooms.takeOff', { name: revealDirectionControls(name) })}
      icon={Icons.Delete}
      critical
      onSelect={() => {
        onClose();
        void removeSpaceChild(client, parent.roomId, roomId);
      }}
    />
  );
}

/** Actions on the explicit child link, independent of membership in the listed room. */
export function SuggestedListingEntry({
  parent,
  roomId,
  suggested,
  onClose,
}: {
  parent: Room;
  roomId: string;
  suggested: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  return (
    <MenuEntry
      icon={Icons.Star}
      label={
        suggested
          ? t('featureUi.lobby.hierarchyItemMenu.unsetSuggested')
          : t('featureUi.lobby.hierarchyItemMenu.setSuggested')
      }
      onSelect={() => {
        onClose();
        void setSpaceChildSuggested(client, parent, roomId, !suggested);
      }}
    />
  );
}
