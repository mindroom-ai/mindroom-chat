import { type ReactNode, useRef } from 'react';
import { Icon, Icons, toRem, type RectCords } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { useSpace } from '../matrix/hooks/useSpace';
import { RoomActionsMenu } from '../room/RoomActionsMenu';
import { useRoomActionDialog } from '../room/useRoomActionDialog';
import { SPACE_MENU_WIDTH, SpaceMenu } from '../sidebar/space/SpaceMenu';
import { useSpaceRoomSections } from '../sidebar/space/SpaceRoomSection';
import { useSpaceQuickDialogs, useSpaceQuickPermissions } from '../spaces/SpaceActions';
import { Lobby as SpaceLobby, type LobbyEntryProps } from '../spaces/lobby/Lobby';
import { RemoveSpaceListingEntry, SuggestedListingEntry } from '../spaces/lobby/HierarchyItemMenu';
import { PopOut } from '../ui/directional';
import { IconButton, Menu } from '../ui/glass/GlassPrimitives';
import { MenuGroup } from '../ui/MenuEntry';
import * as css from '../ui/ScrollableMenu.css';
import { LoneTouchTarget } from '../ui/styles/TouchTarget.css';
import { headerDismissTrap } from '../ui/useHeaderPopup';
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

function SpaceMenuSurface({
  space,
  parentId,
  listing,
  close,
  dialogs,
}: {
  space: Room;
  parentId?: string;
  listing: ReactNode;
  close: () => void;
  dialogs: ReturnType<typeof useSpaceQuickDialogs>;
}) {
  const { sort } = useSpaceRoomSections(space.roomId, undefined, parentId);
  return (
    <SpaceMenu
      space={space}
      sort={sort}
      dialogs={dialogs}
      onClose={close}
      listingEntries={listing}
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
  const { opening, open, close } = useObjectMenuState(
    enabled ? (joinedRoom?.roomId ?? item.roomId) : undefined
  );
  const trigger = useObjectMenuTrigger(
    (anchor, element) => open({ anchor, trigger: optionsRef.current ?? element }),
    {
      enabled,
      allowControl: (control) =>
        control === optionsRef.current || control.hasAttribute('data-card-opener'),
    }
  );
  const finish = () => {
    if (opening) close(opening);
  };
  const trap = headerDismissTrap((dismissed) => {
    if (opening) close(opening, dismissed);
  });
  const { dialog, showDialog } = useRoomActionDialog(joinedRoom?.roomId);
  const listing = editableParent && (
    <>
      <SuggestedListingEntry
        parent={editableParent}
        roomId={item.roomId}
        suggested={item.content.suggested === true}
        onClose={finish}
      />
      <RemoveSpaceListingEntry parent={editableParent} roomId={item.roomId} onClose={finish} />
    </>
  );
  const joinedSpace = item.space ? joinedRoom : undefined;
  const anchor = enabled ? opening?.anchor : undefined;
  return (
    <div {...trigger}>
      {children(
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
      {anchor && !joinedSpace && (
        <PopOut
          anchor={anchor}
          position="Bottom"
          align="End"
          offset={4}
          content={
            <FocusTrap focusTrapOptions={trap}>
              {joinedRoom ? (
                <RoomActionsMenu
                  room={joinedRoom}
                  spaceId={space.roomId}
                  listing={{ entries: listing }}
                  opener={optionsRef.current ?? undefined}
                  submenuSide="Left"
                  close={finish}
                  showDialog={showDialog}
                />
              ) : (
                <Menu
                  className={css.ScrollableMenu}
                  style={{ width: css.anchoredMenuWidth, maxWidth: toRem(SPACE_MENU_WIDTH) }}
                >
                  <div className={css.ScrollableMenuRows}>
                    <MenuGroup>{listing}</MenuGroup>
                  </div>
                </Menu>
              )}
            </FocusTrap>
          }
        />
      )}
      {joinedSpace && (
        <LobbySpaceOptions
          space={joinedSpace}
          parentId={item.parentId}
          anchor={anchor}
          listing={listing}
          trap={trap}
          close={finish}
        />
      )}
      {dialog}
    </div>
  );
}

function LobbySpaceOptions({
  space,
  parentId,
  anchor,
  listing,
  trap,
  close,
}: {
  space: Room;
  parentId?: string;
  anchor?: RectCords;
  listing: ReactNode;
  trap: ReturnType<typeof headerDismissTrap>;
  close: () => void;
}) {
  const dialogs = useSpaceQuickDialogs(space);
  return (
    <>
      <PopOut
        anchor={anchor}
        position="Bottom"
        align="End"
        offset={4}
        content={
          anchor && (
            <FocusTrap focusTrapOptions={trap}>
              <Menu
                className={css.ScrollableMenu}
                style={{ width: css.anchoredMenuWidth, maxWidth: toRem(SPACE_MENU_WIDTH) }}
              >
                <div className={css.ScrollableMenuRows}>
                  <SpaceMenuSurface
                    space={space}
                    parentId={parentId}
                    listing={listing}
                    close={close}
                    dialogs={dialogs}
                  />
                </div>
              </Menu>
            </FocusTrap>
          )
        }
      />
      {dialogs.dialog}
    </>
  );
}
