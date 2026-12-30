import {
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type MouseEventHandler,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { Icon, Icons, Text, type IconSrc, type RectCords } from 'folds';
import { atom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { IconButton } from '../../ui/glass/GlassPrimitives';
import { SpaceAvatar, useSpaceAvatarSrc } from '../../avatars/SpaceAvatar';
import { NavCategoryHeader } from '../../ui/nav/NavCategoryHeader';
import { RoomNavCategoryButton } from '../room-nav/RoomNavCategoryButton';
import { useSubspaceDrag } from '../room-nav/SortableRoomList';
import { UnreadBadge, UnreadBadgeCenter } from '../../ui/UnreadBadge';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { MenuGroup } from '../../ui/MenuEntry';
import { useLongPress } from '../../lib/hooks/useLongPress';
import { isContextMenuKey } from '../../lib/keyboard';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { useFocusSpace } from '../../navigation/useFocusSpace';
import { navigationRoomToUnreadAtom } from '../../notifications/navigationUnread';
import {
  SpaceAddMenuEntries,
  useSpaceQuickDialogs,
  useSpaceQuickPermissions,
} from '../../spaces/SpaceActions';
import {
  type CollapsedSectionUnread,
  getCollapsedSectionUnread,
} from '../../spaces/spaceRoomSections';
import { QuietHighlightDot, QuietUnreadDot } from '../ListNavigation.css';
import type { RoomSortOptions } from '../room-nav/RoomSortMenuContent';
import { SectionMenuPopOut } from '../SectionMenuPopOut';
import { SPACE_MENU_WIDTH, SpaceMenu } from './SpaceMenu';
import { RemoveSpaceListingEntry } from '../../spaces/lobby/HierarchyItemMenu';
import * as css from './SpaceSectionHeader.css';

const EMPTY_UNREAD_ATOM = atom((): CollapsedSectionUnread | undefined => undefined);
// Let section CSS set the height, and align the branch guide with the disclosure button.
export const COMPACT_HEADER_STYLE = { minHeight: undefined, paddingInline: 0 };

export type SectionHeaderButtonProps = {
  buttonRef?: Ref<HTMLButtonElement>;
  label: string;
  avatar?: ReactNode;
  categoryId: string;
  closed: boolean;
  shownRoomIds: readonly string[];
  selectedRoomId: string | undefined;
  quietUnread?: boolean;
  onClick: MouseEventHandler<HTMLElement>;
  /** Render the space name as a separate focus action, leaving just the chevron to fold. */
  onFocusSpace?: MouseEventHandler<HTMLButtonElement>;
  nameProps?: ComponentPropsWithoutRef<'button'>;
};

/**
 * Collapsible heading for a sidebar room section. Keeps one button mounted across toggles
 * (preserving keyboard focus) and subscribes to unread state only while collapsed.
 */
export function SectionHeaderButton({
  buttonRef,
  label,
  avatar,
  categoryId,
  closed,
  shownRoomIds,
  selectedRoomId,
  quietUnread = false,
  onClick,
  onFocusSpace,
  nameProps,
}: SectionHeaderButtonProps) {
  const { t } = useTranslation();
  const unreadAtom = useMemo(
    () =>
      closed
        ? atom((get) =>
            getCollapsedSectionUnread(
              true,
              shownRoomIds,
              selectedRoomId,
              get(navigationRoomToUnreadAtom)
            )
          )
        : EMPTY_UNREAD_ATOM,
    [closed, shownRoomIds, selectedRoomId]
  );
  const unread = useAtomValue(unreadAtom);
  const unreadLabel = unread ? t('featureUi.spaceNav.subspaceUnread', { name: label }) : undefined;
  const badge = unread && (
    <span className={css.UnreadSlot} aria-hidden="true">
      <UnreadBadgeCenter>
        <span data-unread data-highlight={unread.highlight ? 'true' : undefined}>
          {quietUnread ? (
            <span className={unread.highlight ? QuietHighlightDot : QuietUnreadDot} />
          ) : (
            <UnreadBadge count={0} highlight={unread.highlight} />
          )}
        </span>
      </UnreadBadgeCenter>
    </span>
  );

  if (onFocusSpace) {
    return (
      <>
        <RoomNavCategoryButton
          className={css.DisclosureButton}
          closed={closed}
          data-category-id={categoryId}
          aria-label={t('featureUi.spaceNav.toggleSpaceRooms', { name: label })}
          onClick={onClick}
        />
        {/* eslint-disable-next-line mindroom/no-raw-button -- The space opener keeps its avatar and clipped name separate from the room-list disclosure. */}
        <button
          {...nameProps}
          type="button"
          ref={buttonRef}
          className={classNames(css.SpaceNameButton, css.HeaderButton)}
          aria-label={unreadLabel}
          onClick={onFocusSpace}
          data-space-focus
        >
          {avatar}
          <Text as="span" size="T300" className={css.SpaceName} truncate {...ownDirectionLine}>
            {label}
          </Text>
          {badge}
        </button>
      </>
    );
  }

  return (
    <RoomNavCategoryButton
      ref={buttonRef}
      className={css.HeaderButton}
      closed={closed}
      data-category-id={categoryId}
      aria-label={unreadLabel}
      after={badge}
      onClick={onClick}
    >
      {label}
    </RoomNavCategoryButton>
  );
}

export type SectionActionButtonProps = {
  icon: IconSrc;
  label: string;
  className?: string;
  'data-home-room-action'?: 'add' | 'new-space';
  'data-space-section-menu'?: SectionMenuKind;
  /** Omit for a direct action; pass the expanded state for a menu trigger. */
  menuOpen?: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
};

/** Compact hover/focus action icon button inside a collapsible sidebar section header. */
export function SectionActionButton({
  icon,
  label,
  className,
  menuOpen,
  onClick,
  ...props
}: SectionActionButtonProps) {
  return (
    <IconButton
      size="300"
      radii="300"
      variant="Background"
      fill="None"
      className={classNames(css.ActionButton, className)}
      aria-label={label}
      title={label}
      aria-haspopup={menuOpen === undefined ? undefined : 'menu'}
      aria-expanded={menuOpen}
      {...props}
      onClick={onClick}
    >
      <Icon size="50" src={icon} />
    </IconButton>
  );
}

function SpaceTreeAvatar({ space, name }: { space: Room; name: string }) {
  const src = useSpaceAvatarSrc(space);
  return (
    <span className={css.TreeAvatar} aria-hidden>
      <SpaceAvatar roomId={space.roomId} name={name} src={src} compact alt="" />
    </span>
  );
}

type SectionMenuKind = 'add' | 'space';
type OpenSectionMenu = {
  kind: SectionMenuKind;
  anchor: RectCords;
  position: 'Bottom' | 'Right';
  align: 'Start' | 'End';
  opener: HTMLElement | null;
};

const pointerAnchor = (event: MouseEvent): RectCords => ({
  x: event.clientX,
  y: event.clientY,
  width: 0,
  height: 0,
});

export type SpaceSectionHeaderProps = {
  /** The space this section lists (root space or joined descendant sub-space). */
  space: Room;
  /** Immediate parent space for a sub-space section (`undefined` for root Rooms). */
  parentSpace: Room | undefined;
  isRoot: boolean;
  isEmpty: boolean;
  categoryId: string;
  closed: boolean;
  shownRoomIds: readonly string[];
  selectedRoomId: string | undefined;
  onCategoryClick: MouseEventHandler<HTMLElement>;
  /** Per-section sort controls shown inside the space options menu. */
  sort?: RoomSortOptions;
  /** Use calm quiet dots for collapsed unread state (Home sidebar). */
  quietUnread?: boolean;
  /** Heading level (`aria-level`) for nested space trees (defaults to `3`). */
  headingLevel?: number;
};

/**
 * Collapsible Space sidebar section heading with pure-CSS hover/focus quick actions (`+` and
 * sub-space `⋮`), plus right-click and touch long-press menu support.
 */
export function SpaceSectionHeader({
  space,
  parentSpace,
  isRoot,
  isEmpty,
  categoryId,
  closed,
  shownRoomIds,
  selectedRoomId,
  onCategoryClick,
  sort,
  quietUnread = false,
  headingLevel = 3,
}: SpaceSectionHeaderProps) {
  const { t } = useTranslation();
  const spaceName = revealDirectionControls(useRoomName(space));
  const label = isRoot ? t('sharedUi.space.rooms') : spaceName;
  const focusSpace = useFocusSpace();
  const permissions = useSpaceQuickPermissions(space);
  const dialogs = useSpaceQuickDialogs(space);

  const [menu, setMenu] = useState<OpenSectionMenu>();
  if (menu?.kind === 'add' && !permissions.canAdd) setMenu(undefined);
  const headerRef = useRef<HTMLDivElement>(null);
  const headingButtonRef = useRef<HTMLButtonElement>(null);
  const drag = useSubspaceDrag(space.roomId, headingButtonRef);
  const handleFocusSpace: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (!event.defaultPrevented && !menu) focusSpace(space.roomId);
  };
  const closeMenu = useCallback(() => setMenu(undefined), []);
  // A resting finger opens the menu; moving on after that hold drags instead.
  useEffect(() => {
    if (drag.isDragging) closeMenu();
  }, [drag.isDragging, closeMenu]);

  const contextKind: SectionMenuKind = isRoot ? 'add' : 'space';
  const addLabel = t('featureUi.spaceNav.addToSpace', { name: label });
  const optionsLabel = t('featureUi.spaceNav.subspaceOptions', { name: spaceName });
  const actionCount = (permissions.canAdd ? 1 : 0) + (!isRoot ? 1 : 0);
  const hasActions = actionCount > 0;

  const openAtHeader = (opener: HTMLElement | null = headingButtonRef.current) => {
    const header = headerRef.current;
    if (!header) return;
    setMenu({
      kind: contextKind,
      anchor: header.getBoundingClientRect(),
      position: 'Bottom',
      align: 'Start',
      opener,
    });
  };

  const headingOpener = ({ target, currentTarget }: React.SyntheticEvent<HTMLElement>) => {
    if (!(target instanceof Element) || !currentTarget.contains(target)) return undefined;
    const button = target.closest('button');
    if (!button) return headingButtonRef.current;
    return button === headingButtonRef.current ||
      button.dataset.categoryId === categoryId ||
      button.dataset.spaceSectionMenu === contextKind
      ? button
      : undefined;
  };
  const longPress = useLongPress(
    () => openAtHeader(),
    (event) => hasActions && headingOpener(event) !== undefined
  );

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    const opener = headingOpener(event);
    if (opener === undefined) return;
    event.preventDefault();
    if ((event.nativeEvent as Partial<PointerEvent>).pointerType === 'touch') {
      if (!drag.isDragging) openAtHeader(opener);
      return;
    }
    setMenu({
      kind: contextKind,
      anchor: pointerAnchor(event),
      position: 'Right',
      align: 'Start',
      opener,
    });
  };

  const openFromButton = (kind: SectionMenuKind, opener: HTMLButtonElement) => {
    setMenu({
      kind,
      anchor: opener.getBoundingClientRect(),
      position: 'Bottom',
      align: 'End',
      opener,
    });
  };

  return (
    <>
      <NavCategoryHeader
        ref={headerRef}
        aria-level={headingLevel}
        className={css.Header}
        style={COMPACT_HEADER_STYLE}
        data-actions-count={hasActions ? actionCount : undefined}
        data-empty-add={isEmpty && permissions.canAdd ? 'true' : undefined}
        data-menu-open={menu ? 'true' : undefined}
        {...longPress}
        onContextMenu={hasActions ? handleContextMenu : undefined}
        onKeyDown={(event) => {
          if (!hasActions || !isContextMenuKey(event)) return;
          const opener = headingOpener(event);
          if (opener === undefined) return;
          event.preventDefault();
          event.stopPropagation();
          openAtHeader(opener);
        }}
      >
        <SectionHeaderButton
          buttonRef={isRoot ? headingButtonRef : drag.ref}
          nameProps={drag.nameProps}
          label={label}
          avatar={isRoot ? undefined : <SpaceTreeAvatar space={space} name={spaceName} />}
          categoryId={categoryId}
          closed={closed}
          shownRoomIds={shownRoomIds}
          selectedRoomId={selectedRoomId}
          quietUnread={quietUnread}
          onClick={onCategoryClick}
          onFocusSpace={isRoot ? undefined : handleFocusSpace}
        />
        {hasActions && (
          <div className={css.SectionActions}>
            {permissions.canAdd && (
              <SectionActionButton
                icon={Icons.Plus}
                label={addLabel}
                className={classNames(
                  !isRoot && css.SubspaceAddButton,
                  isEmpty && css.EmptyAddButton
                )}
                data-space-section-menu="add"
                menuOpen={menu?.kind === 'add'}
                onClick={(event) => openFromButton('add', event.currentTarget)}
              />
            )}
            {!isRoot && (
              <SectionActionButton
                icon={Icons.VerticalDots}
                label={optionsLabel}
                data-space-section-menu="space"
                menuOpen={menu?.kind === 'space'}
                onClick={(event) => openFromButton('space', event.currentTarget)}
              />
            )}
          </div>
        )}
      </NavCategoryHeader>
      {menu && (
        <SectionMenuPopOut
          anchor={menu.anchor}
          position={menu.position}
          align={menu.align}
          width={menu.kind === 'space' ? SPACE_MENU_WIDTH : undefined}
          menuRole="menu"
          label={menu.kind === 'add' ? addLabel : optionsLabel}
          returnFocusTo={menu.opener}
          onClose={closeMenu}
        >
          {menu.kind === 'add' ? (
            <MenuGroup>
              <SpaceAddMenuEntries
                spaceId={space.roomId}
                onClose={closeMenu}
                onAddRooms={dialogs.openAddRooms}
                onAddSpaces={isRoot ? undefined : dialogs.openAddSpaces}
              />
            </MenuGroup>
          ) : (
            sort && (
              <SpaceMenu
                space={space}
                sort={sort}
                removeListing={
                  parentSpace && (
                    <RemoveSpaceListingEntry
                      parent={parentSpace}
                      roomId={space.roomId}
                      onClose={closeMenu}
                    />
                  )
                }
                dialogs={dialogs}
                onClose={closeMenu}
              />
            )
          )}
        </SectionMenuPopOut>
      )}
      {dialogs.dialog}
    </>
  );
}
