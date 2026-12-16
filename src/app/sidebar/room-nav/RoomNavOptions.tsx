import type { MouseEvent, RefObject } from 'react';
import { Icon, IconButton, Icons, type RectCords } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { stopPropagation } from '../../lib/keyboard';
import { RoomActionsMenu } from '../../room/RoomActionsMenu';
import type { RoomActionDialog } from '../../room/roomActions';
import { PopOut } from '../../ui/directional';
import { NavItemOptions } from '../../ui/nav/NavItem';

export type RoomNavOptionsProps = {
  room: Room;
  spaceId?: string;
  removeFromSpaceId?: string;
  /** Shown while the row is hovered, holds focus or has its menu open; hidden, it stays mounted. */
  shown: boolean;
  /** Anchor button-opened menus to the whole row when a disclosure trails the trigger. */
  buttonAnchorRef?: RefObject<HTMLElement | null>;
  anchor: RectCords | undefined;
  onAnchorChange: (anchor: RectCords | undefined) => void;
  showDialog: (dialog: RoomActionDialog) => void;
};

/** Hover/focus/context `⋮` options button and portaled menu for a sidebar room row. */
export function RoomNavOptions({
  room,
  spaceId,
  removeFromSpaceId,
  shown,
  buttonAnchorRef,
  anchor,
  onAnchorChange,
  showDialog,
}: RoomNavOptionsProps) {
  const { t } = useTranslation();
  const menuOpen = anchor !== undefined;
  const closeMenu = () => onAnchorChange(undefined);
  const openFromButton = (event: MouseEvent<HTMLButtonElement>) =>
    onAnchorChange((buttonAnchorRef?.current ?? event.currentTarget).getBoundingClientRect());

  const menu = (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        clickOutsideDeactivates: true,
        escapeDeactivates: stopPropagation,
        returnFocusOnDeactivate: false,
        onDeactivate: closeMenu,
      }}
    >
      <RoomActionsMenu
        room={room}
        spaceId={spaceId}
        removeFromSpaceId={removeFromSpaceId}
        submenuSide="Right"
        close={closeMenu}
        showDialog={showDialog}
      />
    </FocusTrap>
  );

  return (
    <NavItemOptions shown={shown}>
      <PopOut anchor={anchor} offset={4} position="Right" align="Start" content={menu}>
        <IconButton
          variant="Background"
          fill="None"
          size="300"
          radii="300"
          aria-label={t('featureUi.roomNav.roomNavItem.moreOptions')}
          aria-pressed={menuOpen}
          onClick={openFromButton}
        >
          <Icon size="50" src={Icons.VerticalDots} />
        </IconButton>
      </PopOut>
    </NavItemOptions>
  );
}
