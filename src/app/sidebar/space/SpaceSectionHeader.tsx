import {
  type MouseEvent,
  type MouseEventHandler,
  type ReactNode,
  type Ref,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import classNames from 'classnames';
import { Icon, IconButton, Icons, Line, Text, type IconSrc, type RectCords } from 'folds';
import { atom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { SpaceAvatar, useSpaceAvatarSrc } from '../../avatars/SpaceAvatar';
import { NavCategoryHeader } from '../../ui/nav/NavCategoryHeader';
import { RoomNavCategoryButton } from '../room-nav/RoomNavCategoryButton';
import { StackedCategoryButton } from '../room-nav/RoomNavCategoryButton.css';
import { type RoomSortInheritOption, RoomSortMenuContent } from '../room-nav/RoomSortMenu';
import type { RoomSortMode } from '../room-nav/roomOrder';
import { UnreadBadge, UnreadBadgeCenter } from '../../ui/UnreadBadge';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { MenuGroup } from '../../ui/MenuEntry';
import { useLongPress } from '../../lib/hooks/useLongPress';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { useFocusSpace } from '../../navigation/useFocusSpace';
import { navigationRoomToUnreadAtom } from '../../notifications/navigationUnread';
import {
  SpaceAddMenuEntries,
  SpaceMenuGroups,
  type SpaceMenuGroupsProps,
  type SpaceQuickDialogHandlers,
  type SpaceQuickPermissions,
  useSpaceQuickDialogs,
  useSpaceQuickPermissions,
} from '../../spaces/SpaceActions';
import {
  type CollapsedSectionUnread,
  getCollapsedSectionUnread,
} from '../../spaces/spaceRoomSections';
import { SectionMenuPopOut } from '../SectionMenuPopOut';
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
  stacked?: boolean;
  onClick: MouseEventHandler<HTMLElement>;
  /** Render the space name as a separate focus action, leaving just the chevron to fold. */
  onFocusSpace?: MouseEventHandler<HTMLButtonElement>;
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
  stacked,
  onClick,
  onFocusSpace,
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
            <span className={unread.highlight ? css.QuietHighlightDot : css.QuietUnreadDot} />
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
        <button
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
      className={classNames(css.HeaderButton, stacked && StackedCategoryButton)}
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
  hasMenu?: boolean;
  menuOpen?: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
};

/** Compact hover/focus action icon button inside a collapsible sidebar section header. */
export function SectionActionButton({
  icon,
  label,
  className,
  hasMenu,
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
      aria-haspopup={hasMenu ? 'menu' : undefined}
      aria-expanded={hasMenu ? Boolean(menuOpen) : undefined}
      {...props}
      onClick={onClick}
    >
      <Icon size="50" src={icon} />
    </IconButton>
  );
}

/** Sub-space options menu with live immediate-parent permissions; mounts only while open. */
function SubspaceOptionsWithParent({
  subspace,
  parentSpace,
  permissions,
  dialogs,
  showAdd,
  pinMode,
  showOverview,
  onClose,
}: {
  subspace: Room;
  parentSpace: Room;
  permissions: SpaceQuickPermissions;
  dialogs: SpaceQuickDialogHandlers;
  showAdd: boolean;
  pinMode?: SpaceMenuGroupsProps['pinMode'];
  showOverview?: boolean;
  onClose: () => void;
}) {
  const parentName = useRoomName(parentSpace);
  const { canAdd: canEditParent } = useSpaceQuickPermissions(parentSpace);
  return (
    <SpaceMenuGroups
      space={subspace}
      permissions={permissions}
      dialogs={dialogs}
      onClose={onClose}
      showAdd={showAdd}
      showOverview={showOverview}
      pinMode={pinMode}
      removeFromParent={
        canEditParent ? { parentSpaceId: parentSpace.roomId, parentName } : undefined
      }
    />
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

type SectionMenuKind = 'add' | 'options' | 'context';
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

const isTouchOrNoHover = (event: MouseEvent): boolean =>
  (event.nativeEvent as Partial<PointerEvent> | undefined)?.pointerType === 'touch' ||
  (typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: none)').matches);

export type SubspaceSortOptions = {
  mode: RoomSortMode;
  inherit?: RoomSortInheritOption;
  showTimes: boolean;
  hasSavedOrder: boolean;
  onModeChange: (mode: RoomSortMode) => void;
  onShowTimesChange: (show: boolean) => void;
};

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
  sort?: SubspaceSortOptions;
  /** Optional sidebar pin entry for space options menus (e.g. `'toggle'` for sub-spaces). */
  pinMode?: SpaceMenuGroupsProps['pinMode'];
  /** Include a `Space overview` entry navigating directly to the space lobby. */
  showOverview?: boolean;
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
  pinMode,
  showOverview = false,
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
  const headerRef = useRef<HTMLDivElement>(null);
  const headingButtonRef = useRef<HTMLButtonElement>(null);
  const handleFocusSpace: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (!event.defaultPrevented && !menu) focusSpace(space.roomId);
  };
  const closeMenu = useCallback(() => setMenu(undefined), []);

  const canOpenContextMenu = !isRoot || permissions.canAdd;
  const contextKind: SectionMenuKind = isRoot ? 'add' : 'context';
  const actionCount = (permissions.canAdd ? 1 : 0) + (!isRoot ? 1 : 0);
  const hasActions = actionCount > 0;

  const openAtHeader = useCallback(() => {
    const header = headerRef.current;
    if (!header) return;
    setMenu({
      kind: contextKind,
      anchor: header.getBoundingClientRect(),
      position: 'Bottom',
      align: 'Start',
      opener: headingButtonRef.current,
    });
  }, [contextKind]);

  const longPress = useLongPress(openAtHeader, () => canOpenContextMenu);

  const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    if ((event.nativeEvent as Partial<PointerEvent>).pointerType === 'touch') {
      openAtHeader();
      return;
    }
    setMenu({
      kind: contextKind,
      anchor: pointerAnchor(event),
      position: 'Right',
      align: 'Start',
      opener:
        (event.target instanceof Element ? event.target.closest('button') : null) ??
        headingButtonRef.current,
    });
  };

  const openAddFromButton = (event: MouseEvent<HTMLButtonElement>) => {
    setMenu({
      kind: 'add',
      anchor: event.currentTarget.getBoundingClientRect(),
      position: 'Bottom',
      align: 'End',
      opener: event.currentTarget,
    });
  };

  const openOptionsFromButton = (event: MouseEvent<HTMLButtonElement>) => {
    setMenu({
      kind: isTouchOrNoHover(event) ? 'context' : 'options',
      anchor: event.currentTarget.getBoundingClientRect(),
      position: 'Bottom',
      align: 'End',
      opener: event.currentTarget,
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
        onContextMenu={canOpenContextMenu ? handleContextMenu : undefined}
      >
        <SectionHeaderButton
          buttonRef={headingButtonRef}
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
                label={t('featureUi.spaceNav.addToSpace', { name: label })}
                className={classNames(
                  !isRoot && css.SubspaceAddButton,
                  isEmpty && css.EmptyAddButton
                )}
                hasMenu
                menuOpen={menu?.kind === 'add'}
                onClick={openAddFromButton}
              />
            )}
            {!isRoot && (
              <SectionActionButton
                icon={Icons.VerticalDots}
                label={t('featureUi.spaceNav.subspaceOptions', { name: spaceName })}
                hasMenu
                menuOpen={menu?.kind === 'options' || menu?.kind === 'context'}
                onClick={openOptionsFromButton}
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
          returnFocusTo={menu.opener}
          onClose={closeMenu}
        >
          {menu.kind === 'add' ? (
            <MenuGroup>
              <SpaceAddMenuEntries
                spaceId={space.roomId}
                roomsOnly={isRoot}
                onClose={closeMenu}
                onAddRooms={dialogs.openAddRooms}
                onAddSpaces={dialogs.openAddSpaces}
              />
            </MenuGroup>
          ) : (
            <>
              {sort && (
                <>
                  <RoomSortMenuContent
                    mode={sort.mode}
                    showTimes={sort.showTimes}
                    hasSavedOrder={sort.hasSavedOrder}
                    inherit={
                      sort.inherit
                        ? {
                            ...sort.inherit,
                            onReset: () => {
                              sort.inherit!.onReset();
                              closeMenu();
                            },
                          }
                        : undefined
                    }
                    onModeChange={(nextMode) => {
                      sort.onModeChange(nextMode);
                      closeMenu();
                    }}
                    onShowTimesChange={sort.onShowTimesChange}
                    inlineDisplay
                  />
                  <Line size="300" />
                </>
              )}
              {parentSpace ? (
                <SubspaceOptionsWithParent
                  subspace={space}
                  parentSpace={parentSpace}
                  permissions={permissions}
                  dialogs={dialogs}
                  showAdd={menu.kind === 'context'}
                  pinMode={pinMode}
                  showOverview={showOverview}
                  onClose={closeMenu}
                />
              ) : (
                <SpaceMenuGroups
                  space={space}
                  permissions={permissions}
                  dialogs={dialogs}
                  onClose={closeMenu}
                  showAdd={menu.kind === 'context'}
                  showOverview={showOverview}
                  pinMode={pinMode}
                />
              )}
            </>
          )}
        </SectionMenuPopOut>
      )}
      {dialogs.dialog}
    </>
  );
}
