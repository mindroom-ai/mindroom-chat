import { type ReactNode, useRef } from 'react';
import { Box, Icon, Icons, Text, type IconSrc } from 'folds';
import { Navigate, useLocation, useMatch, useNavigate, useSearchParams } from 'react-router-dom';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { Line } from '../../ui/glass/GlassPrimitives';
import { PageNav, PageNavContent, PageNavHeader } from '../../ui/page/Page';
import { useScrolledBeneath } from '../../ui/glass/useScrolledBeneath';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { NavCategory, NavItem, NavItemContent, NavLink } from '../../ui/nav/NavItem';
import { useRoomListShortcuts } from '../useRoomListShortcuts';
import { JoinBeforeNavigate } from '../../rooms/join/JoinBeforeNavigate';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useResolvedRoomIdOrAlias } from '../../navigation/useResolvedRoomIdOrAlias';
import { useRoomExitTarget } from '../../navigation/useRoomExit';
import { useRoomRouteParams } from '../../navigation/useRoomRouteParams';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import { useNavToActivePathMapper } from '../../routes/useNavToActivePathMapper';
import { SpaceProvider, useSpace } from '../../matrix/hooks/useSpace';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { LiveThreadsDock } from '../threads/LiveThreadsDock';
import { MarkRoomsReadMenuItem } from '../../notifications/MarkRoomsReadMenuItem';
import { SidebarSearchLauncher } from '../SidebarSearchLauncher';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { MenuGroup } from '../../ui/MenuEntry';
import { NavOptionsMenu } from '../../ui/nav/NavOptionsMenu';
import {
  SpaceAddMenuEntries,
  SpaceMenuGroups,
  useSpaceQuickDialogs,
  useSpaceQuickPermissions,
} from '../../spaces/SpaceActions';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { getRoomSearchParams, getSpaceThreadsSearchParams } from '../../routes/pathSearchParam';
import { getHomeRoomReveal } from '../../routes/roomNavigateState';
import { SPACE_LOBBY_PATH, SPACE_THREADS_PATH } from '../../routes/paths';
import {
  getDirectRoomPath,
  getHomePath,
  getHomeRoomPath,
  getSpaceLobbyPath,
  getSpacePath,
  getSpaceRoomPath,
  getSpaceThreadsPath,
  isRoomIdOrAliasSegment,
  withSearchParam,
} from '../../routes/pathUtils';
import { useClientStartupContext } from '../../matrix/ClientStartupContext';
import { RouteResolving } from '../../room/RoomRoute';
import {
  canRenderRoutedRoom,
  shouldDeferRoomRouteFallback,
} from '../../navigation/routeVisibility';
import { useJoinedParentSpaces } from '../../matrix/state/useSpaceSearchRooms';
import { BackToListButton } from '../../ui/page/PhoneBackButton';
import { RoomSortMenuContent } from '../room-nav/RoomSortMenuContent';
import { SortableRoomGroup } from '../room-nav/SortableRoomList';
import { SpaceRoomSection, type SpaceSortControl, useSpaceRoomSections } from './SpaceRoomSection';
import { makeNavScrollMemoryKey, useNavScrollPosition } from '../../ui/nav/navScrollMemory';
import { TopNavCategory } from '../home/HomeSections.css';
import { AllThreadsIcon } from '../home/HomeSectionChrome';
import { ListChrome, ListInset, ListNavigation } from '../ListNavigation.css';
import * as spaceHeaderCss from './SpaceHeader.css';
import * as spaceSectionCss from './SpaceRoomSection.css';

/**
 * The `/:spaceIdOrAlias/` routes: the joined space as context for its pages.
 * The same shape is the app's room link (`/<room>` and `/<room>/<$event>`,
 * what matrix-to links open), so a room or an event goes to its room route.
 * The joined rooms list re-renders the route when a join lands.
 */
export function SpaceRouteProvider({ children }: { children: ReactNode }) {
  const mx = useMatrixClient();
  const directs = useAtomValue(mDirectAtom);
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const { hasCompletedInitialSync } = useClientStartupContext();
  const [searchParams] = useSearchParams();
  const { spaceIdOrAlias = '', roomIdOrAlias: second } = useRoomRouteParams();
  const { roomId, serverRoomId, isResolvingAlias } = useResolvedRoomIdOrAlias(spaceIdOrAlias);
  const room = mx.getRoom(roomId ?? '');
  const joined = canRenderRoutedRoom(room, joinedRoomIds);
  const eventId = second?.startsWith('$') ? second : undefined;
  useRoomExitTarget(joined && room?.isSpaceRoom() && !eventId ? serverRoomId : undefined, 'space');
  const { viaServers, threadId } = getRoomSearchParams(searchParams);

  // The root would restore the last route, which can be this same invalid address.
  if (!isRoomIdOrAliasSegment(spaceIdOrAlias)) return <Navigate to={getHomePath()} replace />;

  // An alias the client does not know yet resolves through the server first.
  if (isResolvingAlias) return <RouteResolving />;

  if (eventId || (joined && room && !room.isSpaceRoom())) {
    const path =
      room && directs.has(room.roomId)
        ? getDirectRoomPath(spaceIdOrAlias, eventId)
        : getHomeRoomPath(spaceIdOrAlias, eventId);
    return (
      <Navigate
        to={withSearchParam(path, { viaServers: viaServers?.join(','), threadId })}
        replace
      />
    );
  }
  // Before the first sync a space missing from the cache may still turn out to be joined.
  if (
    shouldDeferRoomRouteFallback({
      hasCompletedInitialSync,
      isResolvingAlias,
      room,
      routedRoomIds: joinedRoomIds,
    })
  ) {
    return <RouteResolving />;
  }
  if (!room || !joined) {
    return (
      <JoinBeforeNavigate
        key={spaceIdOrAlias}
        roomIdOrAlias={spaceIdOrAlias}
        threadId={threadId}
        viaServers={viaServers}
      />
    );
  }
  return (
    <SpaceProvider key={room.roomId} value={room}>
      {children}
    </SpaceProvider>
  );
}

type SpaceHeaderProps = {
  /** The space's rooms, which Mark as Read covers. */
  roomIds: string[];
  /** Joined parent spaces when viewing a sub-space standalone. */
  parents: Room[];
  /** Sort & activity-times controls for this space. */
  sort: SpaceSortControl;
};

/** A sub-space's way back to the room list of the space that holds it. */
function ParentSpaceBack({ parent, others }: { parent: Room; others: Room[] }) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const name = revealDirectionControls(useRoomName(parent));
  const listPath = (room: Room) => getSpacePath(getCanonicalAliasOrRoomId(client, room.roomId));
  return (
    <BackToListButton
      to={listPath(parent)}
      openedFrom={others.map(listPath)}
      label={t('featureUi.spaceNav.backToParent', { name })}
    />
  );
}

/** The space's title bar: its name, quick add menu when allowed, and space options menu. */
function SpaceHeader({ roomIds, parents, sort }: SpaceHeaderProps) {
  const { t } = useTranslation();
  const space = useSpace();
  const name = revealDirectionControls(useRoomName(space));
  const permissions = useSpaceQuickPermissions(space);
  const navigate = useNavigate();
  const dialogs = useSpaceQuickDialogs(space, {
    onLeft: () => void navigate(getHomePath()),
  });
  const [parent, ...otherParents] = parents;
  return (
    <PageNavHeader className={spaceHeaderCss.SpaceHeader}>
      <Box gap="100" grow="Yes" alignItems="Center">
        {parent ? (
          <ParentSpaceBack parent={parent} others={otherParents} />
        ) : (
          <BackToListButton
            to={getHomePath()}
            label={t('featureUi.spaceNav.backToParent', { name: t('nav.home') })}
          />
        )}
        <Box grow="Yes">
          {/* Not a heading: the lobby's hero names the space as its h2 (page-header-glass). */}
          <Text truncate size="H5" title={name} {...ownDirectionLine}>
            {name}
          </Text>
        </Box>
        <Box alignItems="Center" gap="100" shrink="No">
          {permissions.canAdd && (
            <NavOptionsMenu
              icon={Icons.Plus}
              label={t('featureUi.spaceNav.addToSpace', { name })}
              width={220}
              buttonClassName={spaceHeaderCss.SpaceHeaderPairedAction}
            >
              {(close) => (
                <MenuGroup>
                  <SpaceAddMenuEntries
                    spaceId={space.roomId}
                    onClose={close}
                    onAddRooms={dialogs.openAddRooms}
                    onAddSpaces={dialogs.openAddSpaces}
                  />
                </MenuGroup>
              )}
            </NavOptionsMenu>
          )}
          <NavOptionsMenu
            label={t('featureUi.spaceNav.options')}
            width={220}
            menuRole="menu"
            buttonClassName={
              permissions.canAdd
                ? spaceHeaderCss.SpaceHeaderPairedAction
                : spaceHeaderCss.SpaceHeaderLoneAction
            }
          >
            {(close) => (
              <>
                <RoomSortMenuContent
                  mode={sort.mode}
                  showTimes={sort.showTimes}
                  hasSavedOrder={sort.hasSavedOrder}
                  onModeChange={sort.setMode}
                  onShowTimesChange={sort.setShowTimes}
                  onClose={close}
                />
                <Line size="300" />
                <SpaceMenuGroups
                  space={space}
                  permissions={permissions}
                  dialogs={dialogs}
                  onClose={close}
                  showAdd={false}
                  pinMode="toggle"
                  beforeMain={<MarkRoomsReadMenuItem roomIds={roomIds} onClose={close} />}
                />
              </>
            )}
          </NavOptionsMenu>
        </Box>
      </Box>
      {dialogs.dialog}
    </PageNavHeader>
  );
}

type SpacePageLinkProps = {
  icon: IconSrc;
  label: string;
  scopedLabel: string;
  to: string;
  selected: boolean;
};

/** One of the shortcuts above the space's rooms, linking to one of its pages. */
function SpacePageLink({ icon, label, scopedLabel, to, selected }: SpacePageLinkProps) {
  return (
    <NavItem aria-selected={selected} radii="300" className={spaceHeaderCss.ShortcutItem}>
      <NavLink to={to} aria-label={scopedLabel} title={scopedLabel}>
        <NavItemContent as="span" className={spaceHeaderCss.ShortcutContent}>
          <Icon className={spaceHeaderCss.ShortcutIcon} size="50" src={icon} aria-hidden />
          <Text as="span" size="Inherit">
            {label}
          </Text>
        </NavItemContent>
      </NavLink>
    </NavItem>
  );
}

/** The navigation of a space: search, lobby, its rooms and sub-space sections, threads, and recently opened. */
export function Space() {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const space = useSpace();
  const title = revealDirectionControls(useRoomName(space));
  // On a phone, opening the list keeps the remembered room for the next visit.
  useNavToActivePathMapper(space.roomId, true);
  const selectedRoomId = useSelectedRoom();
  const { key: routeKey, state: routeState } = useLocation();
  // A phone's top bar holds the same field.
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const spaceIdOrAlias = getCanonicalAliasOrRoomId(client, space.roomId);
  const lobbySelected = useMatch(SPACE_LOBBY_PATH) !== null;
  const [searchParams] = useSearchParams();
  const threadsSelected =
    useMatch(SPACE_THREADS_PATH) !== null &&
    !getSpaceThreadsSearchParams(searchParams).needsYouOutside;
  const listScrollRef = useRef<HTMLDivElement>(null);
  const chromeRef = useRef<HTMLDivElement>(null);
  const stickyChromeRef = useScrolledBeneath(chromeRef, true);
  useNavScrollPosition(
    makeNavScrollMemoryKey(client.getSafeUserId(), space.roomId),
    listScrollRef,
    selectedRoomId && getHomeRoomReveal(routeState) === 'reveal' ? routeKey : undefined
  );

  const parents = useJoinedParentSpaces(space.roomId).flatMap(
    (roomId) => client.getRoom(roomId) ?? []
  );
  const {
    spaceRooms,
    sectionTree,
    shortcutRoomIds,
    sort,
    closedCategories,
    onCategoryClick,
    onReorder,
    canMoveRoom,
    onMoveRoom,
  } = useSpaceRoomSections(space.roomId, selectedRoomId, parents[0]?.roomId);
  const spaceRoomPath = (roomId: string) =>
    getSpaceRoomPath(spaceIdOrAlias, getCanonicalAliasOrRoomId(client, roomId));
  const threadsPath = getSpaceThreadsPath(spaceIdOrAlias);
  useRoomListShortcuts(shortcutRoomIds, selectedRoomId, spaceRoomPath, {
    path: threadsPath,
    selected: threadsSelected,
  });

  const rootNodes = sectionTree.filter((node) => node.section.isRoot);
  const subspaceNodes = sectionTree.filter((node) => !node.section.isRoot);
  const renderSection = (node: (typeof sectionTree)[number]) => (
    <SpaceRoomSection
      key={node.section.categoryId}
      section={node.section}
      childNodes={node.children}
      subtreeShownRoomIds={node.subtreeShownRoomIds}
      spaceId={space.roomId}
      spaceIdOrAlias={spaceIdOrAlias}
      selectedRoomId={selectedRoomId}
      closedCategories={closedCategories}
      onCategoryClick={onCategoryClick}
      onReorder={onReorder}
      pinMode="toggle"
    />
  );

  return (
    <PageNav label={title} className={ListNavigation}>
      <PageNavContent
        scrollRef={listScrollRef}
        className={ListInset}
        header={
          <div ref={stickyChromeRef} className={ListChrome}>
            <SpaceHeader roomIds={spaceRooms} parents={parents} sort={sort} />
            <NavCategory className={TopNavCategory}>
              <SidebarSearchLauncher phone={phone} />
              <div className={spaceHeaderCss.ShortcutRow}>
                <SpacePageLink
                  icon={AllThreadsIcon}
                  label={t('home.recent.allThreads')}
                  scopedLabel={t('featureUi.spaceNav.allThreadsIn', { name: title })}
                  to={threadsPath}
                  selected={threadsSelected}
                />
                <SpacePageLink
                  icon={Icons.Category}
                  label={t('featureUi.spaceNav.overview')}
                  scopedLabel={t('featureUi.spaceNav.overviewOf', { name: title })}
                  to={getSpaceLobbyPath(spaceIdOrAlias)}
                  selected={lobbySelected}
                />
              </div>
            </NavCategory>
          </div>
        }
      >
        <Box direction="Column" gap="300" className={spaceSectionCss.RoomListRowSize}>
          <SortableRoomGroup canMoveRoom={canMoveRoom} onMoveRoom={onMoveRoom}>
            {rootNodes.map(renderSection)}
            {subspaceNodes.length > 0 && (
              <div className={spaceSectionCss.SpaceSectionStack}>
                {subspaceNodes.map(renderSection)}
              </div>
            )}
          </SortableRoomGroup>
        </Box>
      </PageNavContent>
      <LiveThreadsDock spaceId={space.roomId} chromeRef={chromeRef} />
    </PageNav>
  );
}
