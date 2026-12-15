import type { MouseEvent, ReactNode, RefObject } from 'react';
import { Icon, IconButton, Icons, type RectCords } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { stopPropagation } from '../../lib/keyboard';
import { RoomActionsMenu } from '../../room/RoomActionsMenu';
import type { RoomActionDialog } from '../../room/roomActions';
import { PopOut } from '../../ui/directional';
import { NavItemOptions } from '../../ui/nav/NavItem';

type RowOptionsProps = {
  /** For rows with hover/context options; previews always show their own trailing button. */
  shown?: boolean;
  /** Anchor button-opened menus to the whole row when a disclosure trails the trigger. */
  buttonAnchorRef?: RefObject<HTMLElement | null>;
  anchor: RectCords | undefined;
  onAnchorChange: (anchor: RectCords | undefined) => void;
};

export type RoomNavOptionsProps = RowOptionsProps & {
  room: Room;
  spaceId?: string;
  removeFromSpaceId?: string;
  shown: boolean;
  showDialog: (dialog: RoomActionDialog) => void;
};

export function RoomNavOptions({
  room,
  spaceId,
  removeFromSpaceId,
  showDialog,
  ...options
}: RoomNavOptionsProps) {
  return (
    <RoomRowOptions
      {...options}
      renderMenu={(close) => (
        <RoomActionsMenu
          room={room}
          spaceId={spaceId}
          removeFromSpaceId={removeFromSpaceId}
          submenuSide="Right"
          close={close}
          showDialog={showDialog}
        />
      )}
    />
  );
}

/** Keyboard and pointer-accessible options button and portaled menu for either kind of row. */
export function RoomRowOptions({
  shown,
  buttonAnchorRef,
  anchor,
  onAnchorChange,
  renderMenu,
}: RowOptionsProps & {
  renderMenu: (close: () => void) => ReactNode;
}) {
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
      {renderMenu(closeMenu)}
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
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={openFromButton}
        >
          <Icon size="50" src={Icons.VerticalDots} />
        </IconButton>
      </PopOut>
    </NavItemOptions>
  );
}
