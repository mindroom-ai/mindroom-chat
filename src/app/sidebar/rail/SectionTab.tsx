import { useOpenDestination } from '../../navigation/destinationContext';
import { APP_PAGE_DESTINATIONS } from '../../destinations/destinationDefinitions';
import { type ReactNode } from 'react';
import { Icon, type IconSrc } from 'folds';
import { useAtomValue, useSetAtom } from 'jotai';
import { useNavigate } from 'react-router-dom';
import {
  SidebarAvatar,
  SidebarItem,
  SidebarItemBadge,
  SidebarItemTooltip,
} from '../../ui/sidebar/SidebarItem';
import { UnreadBadge } from '../../ui/UnreadBadge';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { phoneNavDrawerOpenAtom } from '../../navigation/phoneNavDrawer';
import { useNavToActivePathAtom } from '../../routes/useNavToActivePath';
import { useRoomsUnread } from '../../matrix/state/useUnread';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import { joinPathComponent } from '../../routes/pathUtils';
import { SidebarContextMenu, useSidebarContextMenu } from './SidebarContextMenu';
import type { RailButtonContextMenuProps } from './railVisibilityMenuContext';

type SectionTabProps = {
  /** The section's key among the last opened paths. */
  section: 'home' | 'direct';
  /** Its icon, and the name its tooltip shows and screen readers read. */
  icon: IconSrc;
  label: string;
  selected: boolean;
  /** If supplied, unhandled selected clicks return to the list or close its phone drawer at root. */
  atRoot?: boolean;
  /** The rooms its unread badge counts. */
  rooms: string[];
  /** The local menu's content, including any groups; `close` dismisses it. */
  menu: (close: () => void) => ReactNode;
  menuWidth?: number;
  /** Direct messages are personal, so any unread one stands out like a mention. */
  personal?: boolean;
  /**
   * Lets the navigation panel take the click, given whether the section is shown and whether an
   * open panel may collapse; true when it did.
   */
  onSelect?: (selected: boolean, allowCollapse?: boolean) => boolean;
  /** Context menu props hosted by the rail; when passed, skips the local SidebarContextMenu. */
  contextMenuProps?: RailButtonContextMenuProps;
};

/**
 * A section button of the icon rail (Home, Direct Messages): opens the section, shows its unread
 * count, and opens its menu on right click or a long press.
 */
export function SectionTab({
  section,
  icon,
  label,
  selected,
  atRoot,
  rooms,
  menu,
  menuWidth,
  personal,
  onSelect,
  contextMenuProps,
}: SectionTabProps) {
  const { anchor: menuAnchor, close: closeMenu, buttonProps } = useSidebarContextMenu();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const setPhoneNavDrawerOpen = useSetAtom(phoneNavDrawerOpenAtom);
  const lastPaths = useAtomValue(useNavToActivePathAtom());
  const sectionUnread = useRoomsUnread(rooms, roomToUnreadAtom);
  const navigate = useNavigate();
  const openDestination = useOpenDestination();
  const destination = `page/${section}` as const;
  const { path } = APP_PAGE_DESTINATIONS[destination];
  const openLanding = () => openDestination({ destination });

  const open = () => {
    const allowCollapse = atRoot !== false;
    if (onSelect?.(selected, allowCollapse)) return;
    if (atRoot !== undefined && selected) {
      if (!atRoot) openLanding();
      else if (phone) setPhoneNavDrawerOpen(false);
      return;
    }
    // Switching sections on a phone shows the list instead of restoring the last room.
    const lastPath = phone && !selected ? undefined : lastPaths.get(section);
    if (lastPath && (lastPath.pathname !== path || lastPath.search || lastPath.hash))
      void navigate(joinPathComponent(lastPath));
    else openLanding();
  };

  return (
    <SidebarItem active={selected}>
      <SidebarItemTooltip tooltip={label}>
        {(triggerRef) => (
          <SidebarAvatar
            as="button"
            ref={triggerRef}
            outlined
            aria-label={label}
            onClick={open}
            {...(contextMenuProps ?? buttonProps)}
          >
            <Icon filled={selected} src={icon} />
          </SidebarAvatar>
        )}
      </SidebarItemTooltip>
      {sectionUnread && (
        <SidebarItemBadge hasCount={sectionUnread.total > 0}>
          <UnreadBadge
            dm={personal}
            count={sectionUnread.total}
            highlight={sectionUnread.highlight > 0}
          />
        </SidebarItemBadge>
      )}
      {!contextMenuProps && (
        <SidebarContextMenu anchor={menuAnchor} onClose={closeMenu} width={menuWidth}>
          {menu(closeMenu)}
        </SidebarContextMenu>
      )}
    </SidebarItem>
  );
}
