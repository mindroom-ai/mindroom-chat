import { type MouseEventHandler, type ReactNode, useCallback, useState } from 'react';
import { Avatar, Box, Icon, Icons, Line, Text, type IconSrc, type RectCords } from 'folds';
import { useTranslation } from 'react-i18next';
import { IconMessage2 } from '@tabler/icons-react';
import { MenuEntry, MenuGroup } from '../../ui/MenuEntry';
import { NavCategoryHeader } from '../../ui/nav/NavCategoryHeader';
import { NavButton, NavItem, NavItemContent } from '../../ui/nav/NavItem';
import * as roomNavCss from '../room-nav/RoomNavItem.css';
import { SectionMenuPopOut } from '../SectionMenuPopOut';
import {
  COMPACT_HEADER_STYLE,
  SectionActionButton,
  SectionHeaderButton,
} from '../space/SpaceSectionHeader';
import * as spaceHeaderCss from '../space/SpaceSectionHeader.css';

export const AllThreadsIcon: IconSrc = () => <IconMessage2 size="100%" stroke={1.7} />;

/** Shared leading-icon + label layout for Home's inline and empty-state action rows. */
export function HomeActionRowContent({
  icon,
  label,
  tintedTile = false,
  iconClassName,
  quiet = true,
  after,
}: {
  icon: IconSrc;
  label: string;
  /** Render the subtle rounded tile behind `+` action icons. */
  tintedTile?: boolean;
  iconClassName?: string;
  /** Use muted `300` text priority (default for inline rows); empty-state rows omit priority. */
  quiet?: boolean;
  /** Optional trailing slot aligned to the end edge (such as a hidden-unread badge). */
  after?: ReactNode;
}) {
  return (
    <NavItemContent>
      <Box as="span" alignItems="Center" gap="200" grow="Yes">
        <Avatar
          size="200"
          radii="400"
          className={tintedTile ? roomNavCss.SubtleAvatarTile : undefined}
        >
          <Icon size="100" src={icon} className={iconClassName} aria-hidden="true" />
        </Avatar>
        <Box as="span" grow="Yes">
          <Text as="span" size="Inherit" priority={quiet ? '300' : undefined} truncate>
            {label}
          </Text>
        </Box>
        {after}
      </Box>
    </NavItemContent>
  );
}

/** One of the empty-state shortcuts. */
export function HomeEmptyRoomAction({
  action,
  icon,
  label,
  selected,
  onSelect,
}: {
  /** Value of `data-home-room-action`, which tests and styles select on. */
  action: 'create' | 'join' | 'create-space';
  icon: IconSrc;
  label: string;
  selected?: boolean;
  onSelect: () => void;
}) {
  return (
    <NavItem aria-selected={selected} radii="400" variant="Background">
      <NavButton data-home-room-action={action} onClick={onSelect}>
        <HomeActionRowContent icon={icon} label={label} quiet={false} />
      </NavButton>
    </NavItem>
  );
}

export type HomeSectionHeaderProps = {
  label: string;
  categoryId: string;
  closed: boolean;
  roomIds: readonly string[];
  selectedRoomId: string | undefined;
  onCategoryClick: MouseEventHandler<HTMLElement>;
  addAction?: {
    label: string;
    action: 'add' | 'new-space';
    hasMenu?: boolean;
    menuOpen?: boolean;
    onClick: MouseEventHandler<HTMLButtonElement>;
  };
};

/**
 * A Home tree heading with a collapsed unread dot and an optional always-visible action.
 */
export function HomeSectionHeader({
  label,
  categoryId,
  closed,
  roomIds,
  selectedRoomId,
  onCategoryClick,
  addAction,
}: HomeSectionHeaderProps) {
  return (
    <NavCategoryHeader
      className={spaceHeaderCss.GroupHeader}
      style={COMPACT_HEADER_STYLE}
      data-menu-open={addAction?.menuOpen ? 'true' : undefined}
    >
      <SectionHeaderButton
        label={label}
        categoryId={categoryId}
        closed={closed}
        shownRoomIds={roomIds}
        selectedRoomId={selectedRoomId}
        quietUnread
        onClick={onCategoryClick}
      />
      {addAction && (
        <div className={spaceHeaderCss.GroupActions}>
          <SectionActionButton
            icon={Icons.Plus}
            data-home-room-action={addAction.action}
            label={addAction.label}
            hasMenu={addAction.hasMenu}
            menuOpen={addAction.menuOpen}
            onClick={addAction.onClick}
          />
        </div>
      )}
    </NavCategoryHeader>
  );
}

type AddRoomsMenuState = {
  anchor: RectCords;
  opener: HTMLElement;
};

/** The menu anchored to the Outside spaces header action. */
export function useHomeAddRoomsMenu({
  onCreate,
  onJoin,
  onCreateSpace,
}: {
  onCreate: () => void;
  onJoin: (opener: HTMLElement) => void;
  onCreateSpace?: () => void;
}) {
  const { t } = useTranslation();
  const [menu, setMenu] = useState<AddRoomsMenuState>();

  const close = useCallback(() => setMenu(undefined), []);
  const open: MouseEventHandler<HTMLButtonElement> = (event) =>
    setMenu({
      anchor: event.currentTarget.getBoundingClientRect(),
      opener: event.currentTarget,
    });

  const popover = menu ? (
    <SectionMenuPopOut anchor={menu.anchor} align="End" returnFocusTo={menu.opener} onClose={close}>
      <MenuGroup>
        <MenuEntry
          icon={Icons.Plus}
          label={t('nav.createRoom')}
          data-home-room-action="create"
          onSelect={() => {
            close();
            onCreate();
          }}
        />
        <MenuEntry
          icon={Icons.Link}
          label={t('sharedUi.joinAddressPrompt.joinARoom')}
          data-home-room-action="join"
          onSelect={() => {
            const { opener } = menu;
            close();
            onJoin(opener);
          }}
        />
      </MenuGroup>
      {onCreateSpace && (
        <>
          <Line size="300" />
          <MenuGroup>
            <MenuEntry
              icon={Icons.SpacePlus}
              label={t('featureUi.createSpace.createSpaceModal.newSpace')}
              data-home-room-action="create-space"
              onSelect={() => {
                close();
                onCreateSpace();
              }}
            />
          </MenuGroup>
        </>
      )}
    </SectionMenuPopOut>
  ) : null;

  return { isOpen: Boolean(menu), open, popover };
}

export type HomeAddRoomsMenu = ReturnType<typeof useHomeAddRoomsMenu>;
