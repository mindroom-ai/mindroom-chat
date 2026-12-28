import { type ReactNode, Suspense, lazy, useCallback, useState } from 'react';
import { Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { usePowerLevels } from '../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import { getCanonicalAliasOrRoomId } from '../matrix/matrix';
import { getMatrixToRoom } from '../matrix/matrix-to';
import { getViaServers } from '../matrix/via-servers';
import { StateEvent } from '../matrix/types/room';
import { useOpenCreateRoomModal } from '../navigation/useCreateRoomModal';
import { useOpenCreateSpaceModal } from '../navigation/useCreateSpaceModal';
import { MenuEntry } from '../ui/MenuEntry';
import {
  isSpaceInSidebar,
  pinSpaceToSidebar,
  unpinSpaceFromSidebar,
  useSavedSidebarItems,
} from '../navigation/sidebarSpaces';

const AddExistingModal = lazy(() =>
  import('./AddExistingModal').then((module) => ({ default: module.AddExistingModal }))
);

const InviteUserPrompt = lazy(() =>
  import('../members/invite/InviteUserPrompt').then((module) => ({
    default: module.InviteUserPrompt,
  }))
);

const LeaveRoomPrompt = lazy(() =>
  import('../rooms/LeaveRoomPrompt').then((module) => ({
    default: module.LeaveRoomPrompt,
  }))
);

/**
 * A matrix.to link that opens the space in any Matrix client: by its canonical alias when it has
 * one, else by its ID with the servers that can route to it.
 */
export const getSpaceShareLink = (client: MatrixClient, space: Room): string => {
  const idOrAlias = getCanonicalAliasOrRoomId(client, space.roomId);
  return getMatrixToRoom(idOrAlias, idOrAlias.startsWith('#') ? undefined : getViaServers(space));
};

export type SpaceQuickPermissions = {
  /** Whether the user can add or remove children (`m.space.child`) on this space. */
  canAdd: boolean;
  /** Whether the user can invite members to this space. */
  canInvite: boolean;
};

/** Reactive quick-action permissions for a space (adding children and inviting members). */
export const useSpaceQuickPermissions = (space: Room): SpaceQuickPermissions => {
  const client = useMatrixClient();
  const permissions = useRoomPermissions(useRoomCreators(space), usePowerLevels(space));
  const userId = client.getUserId() ?? '';
  return {
    canAdd: permissions.stateEvent(StateEvent.SpaceChild, userId),
    canInvite: permissions.action('invite', userId),
  };
};

type SpaceQuickDialog = 'addRooms' | 'addSpaces' | 'invite' | 'leave';

export type SpaceQuickDialogHandlers = {
  openAddRooms: () => void;
  openAddSpaces: () => void;
  openInvite: () => void;
  openLeave: () => void;
};

export type SpaceQuickDialogs = SpaceQuickDialogHandlers & {
  /** Single lazy-mounted dialog node to render outside any popover or menu. */
  dialog: ReactNode;
};

/**
 * Manages one active quick-action dialog for `space` (add existing rooms/sub-spaces, invite, or
 * leave), rendered outside popovers so closing a menu keeps the dialog alive.
 */
export const useSpaceQuickDialogs = (
  space: Room,
  options?: { onLeft?: () => void }
): SpaceQuickDialogs => {
  const [active, setActive] = useState<SpaceQuickDialog>();
  const close = useCallback(() => setActive(undefined), []);
  const openAddRooms = useCallback(() => setActive('addRooms'), []);
  const openAddSpaces = useCallback(() => setActive('addSpaces'), []);
  const openInvite = useCallback(() => setActive('invite'), []);
  const openLeave = useCallback(() => setActive('leave'), []);

  const onLeft = options?.onLeft;
  const dialog = active ? (
    <Suspense fallback={null}>
      {active === 'addRooms' && (
        <AddExistingModal kind="rooms" into={space.roomId} requestClose={close} />
      )}
      {active === 'addSpaces' && (
        <AddExistingModal kind="spaces" into={space.roomId} requestClose={close} />
      )}
      {active === 'invite' && <InviteUserPrompt room={space} requestClose={close} />}
      {active === 'leave' && (
        <LeaveRoomPrompt
          roomId={space.roomId}
          requestClose={close}
          onLeft={() => {
            close();
            onLeft?.();
          }}
        />
      )}
    </Suspense>
  ) : null;

  return { dialog, openAddRooms, openAddSpaces, openInvite, openLeave };
};

export type SpaceAddMenuEntriesProps = {
  spaceId: string;
  onClose: () => void;
  onAddRooms: () => void;
  onAddSpaces?: () => void;
  /** Render only the two room entries (used by the root Rooms section `+` button). */
  roomsOnly?: boolean;
};

/** Menu entries for creating or adding existing rooms (and optionally sub-spaces) into a space. */
export function SpaceAddMenuEntries({
  spaceId,
  onClose,
  onAddRooms,
  onAddSpaces,
  roomsOnly = false,
}: SpaceAddMenuEntriesProps) {
  const { t } = useTranslation();
  const openCreateRoom = useOpenCreateRoomModal();
  const openCreateSpace = useOpenCreateSpaceModal();

  return (
    <>
      <MenuEntry
        label={t('featureUi.spaceNav.newRoom')}
        icon={Icons.HashPlus}
        onSelect={() => {
          onClose();
          openCreateRoom(spaceId);
        }}
      />
      <MenuEntry
        label={t('featureUi.spaceNav.addExistingRoom')}
        icon={Icons.Hash}
        onSelect={() => {
          onClose();
          onAddRooms();
        }}
      />
      {!roomsOnly && (
        <>
          <MenuEntry
            label={t('featureUi.spaceNav.newSubspace')}
            icon={Icons.SpacePlus}
            onSelect={() => {
              onClose();
              openCreateSpace(spaceId);
            }}
          />
          <MenuEntry
            label={t('featureUi.spaceNav.addExistingSubspace')}
            icon={Icons.Space}
            onSelect={() => {
              onClose();
              onAddSpaces?.();
            }}
          />
        </>
      )}
    </>
  );
}

/** Pin or unpin a space independently of its membership or its position in Home. */
export function SpaceRailShortcutMenuEntry({
  spaceId,
  onClose,
}: {
  spaceId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const savedItems = useSavedSidebarItems();
  const pinned = isSpaceInSidebar(savedItems, spaceId);
  const label = pinned
    ? t('featureUi.lobby.hierarchyItemMenu.unpinFromSidebar')
    : t('featureUi.lobby.hierarchyItemMenu.pinToSidebar');

  return (
    <MenuEntry
      label={label}
      icon={Icons.Pin}
      onSelect={() => {
        onClose();
        if (pinned) void unpinSpaceFromSidebar(client, spaceId);
        else void pinSpaceToSidebar(client, spaceId);
      }}
    />
  );
}
