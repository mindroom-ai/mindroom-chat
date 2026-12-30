import { type ComponentProps, type ReactElement, type ReactNode, type Ref, useRef } from 'react';
import { Icon, Icons, toRem, type RectCords } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { useSpace } from '../matrix/hooks/useSpace';
import { RoomActionsMenu } from '../room/RoomActionsMenu';
import { useRoomActionDialog } from '../room/useRoomActionDialog';
import { SPACE_MENU_WIDTH, SpaceMenu } from '../sidebar/space/SpaceMenu';
import { useSpaceRoomSections } from '../sidebar/space/SpaceRoomSection';
import {
  type SpaceQuickDialogHandlers,
  useSpaceQuickDialogs,
  useSpaceQuickPermissions,
} from '../spaces/SpaceActions';
import { Lobby as SpaceLobby, type LobbyEntryProps } from '../spaces/lobby/Lobby';
import { RemoveSpaceListingEntry, SuggestedListingEntry } from '../spaces/lobby/HierarchyItemMenu';
import { PopOut } from '../ui/directional';
import { IconButton, Line, Menu } from '../ui/glass/GlassPrimitives';
import { MenuGroup } from '../ui/MenuEntry';
import * as css from '../ui/ScrollableMenu.css';
import { LoneTouchTarget } from '../ui/styles/TouchTarget.css';
import { useObjectMenuState } from '../ui/useObjectMenuState';
import { useObjectMenuTrigger } from '../ui/useObjectMenuTrigger';

export function Lobby() {
  return <SpaceLobby Entry={LobbyEntry} />;
}

function LobbyEntry(props: LobbyEntryProps) {
  return props.parent ? (
    <ListedLobbyEntry {...props} parent={props.parent} />
  ) : (
    <LobbyEntryMenu {...props} />
  );
}

function ListedLobbyEntry(props: LobbyEntryProps & { parent: Room }) {
  const { canAdd } = useSpaceQuickPermissions(props.parent);
  return <LobbyEntryMenu {...props} editableParent={canAdd ? props.parent : undefined} />;
}

type Listing = { suggested: ReactNode; remove: ReactNode };

function SpaceMenuSurface({
  space,
  parentId,
  listing,
  onClose,
  dialogs,
}: {
  space: Room;
  parentId?: string;
  listing: Listing;
  onClose: () => void;
  dialogs: SpaceQuickDialogHandlers;
}) {
  const { sort } = useSpaceRoomSections(space.roomId, undefined, parentId);
  return (
    <SpaceMenu
      space={space}
      sort={sort}
      dialogs={dialogs}
      onClose={onClose}
      suggestedListing={listing.suggested}
      removeListing={listing.remove}
    />
  );
}

function LobbyMenuSurface({ children, ref }: { children: ReactNode; ref?: Ref<HTMLDivElement> }) {
  return (
    <Menu
      ref={ref}
      className={css.ScrollableMenu}
      style={{ width: css.anchoredMenuWidth, maxWidth: toRem(SPACE_MENU_WIDTH) }}
    >
      <div className={css.ScrollableMenuRows}>{children}</div>
    </Menu>
  );
}

function LobbyMenuPopOut({
  anchor,
  trap,
  children,
}: {
  anchor?: RectCords;
  trap: NonNullable<ComponentProps<typeof FocusTrap>['focusTrapOptions']>;
  children: ReactElement;
}) {
  if (!anchor) return null;
  return (
    <PopOut
      anchor={anchor}
      position="Bottom"
      align="End"
      offset={4}
      content={<FocusTrap focusTrapOptions={trap}>{children}</FocusTrap>}
    />
  );
}

function LobbyEntryMenu({
  item,
  joinedRoom,
  children,
  editableParent,
}: LobbyEntryProps & { editableParent?: Room }) {
  const { t } = useTranslation();
  const space = useSpace();
  const label = t('featureUi.lobby.lobbyHeader.moreOptions');
  const optionsRef = useRef<HTMLButtonElement>(null);
  const enabled = !!(joinedRoom || editableParent);
  const { opening, open, finish, trap } = useObjectMenuState(enabled ? item.roomId : undefined);
  const trigger = useObjectMenuTrigger(
    (anchor, element) =>
      open({ anchor, trigger: element.tabIndex >= 0 ? element : (optionsRef.current ?? element) }),
    {
      enabled,
      allowControl: (control) =>
        control === optionsRef.current || control.hasAttribute('data-card-opener'),
    }
  );
  const { dialog, showDialog } = useRoomActionDialog(joinedRoom?.roomId);
  const listing = {
    suggested: editableParent && (
      <SuggestedListingEntry
        parent={editableParent}
        roomId={item.roomId}
        suggested={item.content.suggested === true}
        onClose={finish}
      />
    ),
    remove: editableParent && (
      <RemoveSpaceListingEntry parent={editableParent} roomId={item.roomId} onClose={finish} />
    ),
  };
  const joinedSpace = item.space ? joinedRoom : undefined;
  const anchor = enabled ? opening?.anchor : undefined;
  return (
    <>
      {children(
        trigger,
        enabled && (
          <IconButton
            ref={optionsRef}
            size="300"
            radii="300"
            variant="SurfaceVariant"
            className={LoneTouchTarget}
            aria-label={label}
            aria-haspopup="menu"
            aria-expanded={!!anchor}
            onClick={({ currentTarget }) =>
              open({ anchor: currentTarget.getBoundingClientRect(), trigger: currentTarget })
            }
          >
            <Icon size="100" src={Icons.VerticalDots} />
          </IconButton>
        )
      )}
      {joinedSpace ? (
        <LobbySpaceOptions
          space={joinedSpace}
          parentId={item.parentId}
          anchor={anchor}
          listing={listing}
          trap={trap}
          onClose={finish}
        />
      ) : (
        <LobbyMenuPopOut anchor={anchor} trap={trap}>
          {joinedRoom ? (
            <RoomActionsMenu
              room={joinedRoom}
              spaceId={space.roomId}
              listing={listing}
              opener={optionsRef.current ?? undefined}
              submenuSide="Left"
              close={finish}
              showDialog={showDialog}
            />
          ) : (
            <LobbyMenuSurface>
              <MenuGroup>{listing.suggested}</MenuGroup>
              <Line size="300" />
              <MenuGroup>{listing.remove}</MenuGroup>
            </LobbyMenuSurface>
          )}
        </LobbyMenuPopOut>
      )}
      {dialog}
    </>
  );
}

function LobbySpaceOptions({
  space,
  parentId,
  anchor,
  listing,
  trap,
  onClose,
}: Pick<ComponentProps<typeof LobbyMenuPopOut>, 'anchor' | 'trap'> & {
  space: Room;
  parentId?: string;
  listing: Listing;
  onClose: () => void;
}) {
  const dialogs = useSpaceQuickDialogs(space);
  return (
    <>
      <LobbyMenuPopOut anchor={anchor} trap={trap}>
        <LobbyMenuSurface>
          <SpaceMenuSurface
            space={space}
            parentId={parentId}
            listing={listing}
            onClose={onClose}
            dialogs={dialogs}
          />
        </LobbyMenuSurface>
      </LobbyMenuPopOut>
      {dialogs.dialog}
    </>
  );
}
