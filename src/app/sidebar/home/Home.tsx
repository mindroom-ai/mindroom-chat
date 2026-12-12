import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Icon, Icons, Text } from 'folds';
import { atom, useAtom, type PrimitiveAtom } from 'jotai';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  RelationType,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomEventHandlerMap,
  type RoomState,
} from 'matrix-js-sdk';
import { PageNav, PageNavContent } from '../../ui/page/Page';
import { makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { NavCategory, NavEmptyLayout, NavItem, NavLink } from '../../ui/nav/NavItem';
import { JoinAddressPrompt } from '../../rooms/join/JoinAddressPrompt';
import { getJoinedHomeRoomPath } from '../../rooms/join/joinAddress';
import { RoomNavItem } from '../room-nav/RoomNavItem';
import { SortableRoomGroup } from '../room-nav/SortableRoomList';
import { useMDirectContent } from '../../matrix/state/mDirectList';
import { mergeSearchRoomSources } from '../../matrix/state/useSpaceSearchRooms';
import { useDirectRooms } from '../direct/useDirectRooms';
import { useRoomListShortcuts } from '../useRoomListShortcuts';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  useStateEventCallback,
  type StateEventCallback,
} from '../../matrix/hooks/useStateEventCallback';
import { isAgentTrustStateEvent } from '../../matrix/protocol/roomAgentTrust';
import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import { StateEvent } from '../../matrix/types/room';
import {
  useCreateSpaceModalState,
  useOpenCreateSpaceModal,
} from '../../navigation/useCreateSpaceModal';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import { useHomeCreateSelected } from '../../routes/useHomeSelected';
import { useNavToActivePathMapper } from '../../routes/useNavToActivePathMapper';
import {
  makeNavScrollMemoryKey,
  useNavScrollPosition,
  useNavVirtualizer,
} from '../../ui/nav/navScrollMemory';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../matrix/hooks/useRoomsNotificationPreferences';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { LiveThreadsDock } from '../threads/LiveThreadsDock';
import { CommandPaletteSearchField } from '../../command-palette/CommandPaletteSearchField';
import * as searchFieldCss from '../../ui/SearchField.css';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { getHomeCreatePath, getHomeRoomPath } from '../../routes/pathUtils';
import { getRoomSearchParams } from '../../routes/pathSearchParam';
import { THREADS_PATH } from '../../routes/paths';
import { useOfferedRailButtons } from '../../settings/railButtons';
import { SpaceRoomSection } from '../space/SpaceRoomSection';
import * as spaceSectionCss from '../space/SpaceRoomSection.css';
import { useHomeAgents, type HomeAgent } from './homeAgents';
import { HomeAgentsSection, HomeDirectSection } from './HomeDirectAndAgentSections';
import { splitHomeDirectSections } from './homeDirectSections';
import {
  HomeListTabs,
  HomePeopleFilter,
  type HomeList,
  type HomePeopleList,
} from './HomeListControls';
import {
  HomeActionRowContent,
  HomeEmptyRoomAction,
  HomeNewSpaceRow,
  HomeSectionHeader,
  useHomeAddRoomsMenu,
} from './HomeSectionChrome';
import * as homeSectionsCss from './HomeSections.css';
import { HomeHeader } from './HomeHeader';
import { useHomeRoomSections } from './useHomeRoomSections';
import { HomeUnspacedRoomsSection } from './HomeUnspacedRoomsSection';

const ROOM_ROW_HEIGHT = 36;

/** Tracks mutable DM membership, summary, timeline ordering, and router-roster updates for Direct vs Agents. */
const useDirectSectionMetaVersion = (
  directRooms: readonly Room[],
  topAgentDmRoomIdRef: RefObject<string | undefined>
): number => {
  const mx = useMatrixClient();
  const [version, bump] = useForceUpdate();
  const directIds = useMemo(() => new Set(directRooms.map((room) => room.roomId)), [directRooms]);
  const directIdsRef = useRef<ReadonlySet<string>>(directIds);
  useLayoutEffect(() => {
    directIdsRef.current = directIds;
  }, [directIds]);

  const onStateEvent = useCallback<StateEventCallback>(
    (event, roomState) => {
      const roomId = roomState?.roomId ?? event.getRoomId();
      if (!roomId || !directIdsRef.current.has(roomId)) return;
      const type = event.getType();
      if (type === (StateEvent.RoomMember as string) || isAgentTrustStateEvent(type)) bump();
    },
    [bump]
  );
  useStateEventCallback(mx, onStateEvent);

  useEffect(() => {
    const onMembers = (_event?: MatrixEvent, roomState?: RoomState) => {
      if (!roomState?.roomId || directIdsRef.current.has(roomState.roomId)) bump();
    };
    const onTimeline: RoomEventHandlerMap[RoomEvent.Timeline] = (
      event,
      room,
      toStartOfTimeline,
      _removed,
      data
    ) => {
      if (!room || toStartOfTimeline || !data.liveEvent || !directIdsRef.current.has(room.roomId))
        return;
      if (event.isState() || event.getRelation()?.rel_type === RelationType.Replace) return;
      if (room.roomId === topAgentDmRoomIdRef.current) return;
      bump();
    };
    const hasClientEvents = typeof mx.on === 'function' && typeof mx.removeListener === 'function';
    if (hasClientEvents) {
      mx.on(RoomStateEvent.Members, onMembers);
      mx.on(RoomEvent.Timeline, onTimeline);
    }
    const summaryRooms: Room[] = [];
    directRooms.forEach((room) => {
      if (typeof room.on === 'function' && typeof room.removeListener === 'function') {
        room.on(RoomEvent.Summary, bump);
        summaryRooms.push(room);
      }
    });
    return () => {
      if (hasClientEvents) {
        mx.removeListener(RoomStateEvent.Members, onMembers);
        mx.removeListener(RoomEvent.Timeline, onTimeline);
      }
      summaryRooms.forEach((room) => room.removeListener(RoomEvent.Summary, bump));
    };
  }, [mx, directRooms, topAgentDmRoomIdRef, bump]);

  return version;
};

const normalizeFilter = (value: string) => value.trim().toLocaleLowerCase();
const matches = (query: string, ...labels: Array<string | undefined>) =>
  !query || labels.some((label) => label?.toLocaleLowerCase().includes(query));
const dmMatches = (room: Room, query: string) =>
  matches(query, room.name, room.getAvatarFallbackMember?.()?.userId);
const agentMatches = ({ name, userId }: HomeAgent, query: string) => matches(query, name, userId);

type HomeBrowsingState = {
  tab: HomeList;
  filters: Record<HomePeopleList, string>;
  destination?: { routeKey: string; tab?: HomeList; roomId?: string };
};

// Browsing outlives panel unmounts, but is never written to disk or shared with another client.
const homeBrowsingAtoms = new WeakMap<
  MatrixClient,
  { userId: string; state: PrimitiveAtom<HomeBrowsingState> }
>();
const homeBrowsingAtom = (client: MatrixClient, userId: string) => {
  const saved = homeBrowsingAtoms.get(client);
  if (saved?.userId === userId) return saved.state;
  const state = atom<HomeBrowsingState>({ tab: 'rooms', filters: { dms: '', agents: '' } });
  homeBrowsingAtoms.set(client, { userId, state });
  return state;
};

function HomePeoplePanel({
  list,
  userId,
  selectedRoomId,
  scrollRef,
  revealKey,
  children,
}: {
  list: HomePeopleList;
  userId: string;
  revealKey?: string;
  scrollRef: RefObject<HTMLDivElement | null>;
  selectedRoomId?: string;
  children: ReactNode;
}) {
  useNavScrollPosition(makeNavScrollMemoryKey(userId, `home-${list}`), scrollRef);
  useLayoutEffect(() => {
    if (revealKey && selectedRoomId) {
      scrollRef.current
        ?.querySelector('a[aria-current="page"]')
        ?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [revealKey, scrollRef, selectedRoomId]);
  return <PageNavContent scrollRef={scrollRef}>{children}</PageNavContent>;
}

/** The sortable Rooms tab; all groups share one drag context, including the empty Rooms target. */
function HomeRoomsPanel({
  rooms,
  userId,
  selectedRoomId,
  revealKey,
  listScrollRef,
  children,
}: {
  rooms: ReturnType<typeof useHomeRoomSections>;
  revealKey?: string;
  userId: string;
  selectedRoomId?: string;
  listScrollRef: RefObject<HTMLDivElement | null>;
  children: (
    virtualizer: ReturnType<typeof useNavVirtualizer<HTMLDivElement, Element>>
  ) => ReactNode;
}) {
  const { listedRoomIds, canMoveRoom, onMoveRoom } = rooms;
  const virtualizer = useNavVirtualizer(makeNavScrollMemoryKey(userId, 'home'), {
    getScrollElement: () => listScrollRef.current,
    count: listedRoomIds.length,
    getItemKey: (index) => listedRoomIds[index] ?? index,
    estimateSize: () => ROOM_ROW_HEIGHT,
    overscan: 10,
  });
  useEffect(() => {
    const scroll = listScrollRef.current;
    if (!scroll || !selectedRoomId || !revealKey) return;
    const row = scroll.querySelector('a[aria-current="page"]');
    if (row) row.scrollIntoView?.({ block: 'nearest' });
    else {
      const index = listedRoomIds.indexOf(selectedRoomId);
      if (index !== -1) virtualizer.scrollToIndex(index);
    }
    // A sort or sync does not move the viewport while the user is browsing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedRoomId, revealKey]);
  return (
    <PageNavContent scrollRef={listScrollRef}>
      <SortableRoomGroup canMoveRoom={canMoveRoom} onMoveRoom={onMoveRoom}>
        {children(virtualizer)}
      </SortableRoomGroup>
    </PageNavContent>
  );
}

/** Keep the mounted panel's transient UI scoped to the account. */
export function Home() {
  const userId = useMatrixClient().getSafeUserId();
  return <HomeNavigation key={userId} userId={userId} />;
}

function HomeNavigation({ userId }: { userId: string }) {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { key: routeKey, search } = useLocation();
  const tabsId = useId();
  const listScrollRef = useRef<HTMLDivElement>(null);
  const peopleScrollRef = useRef<HTMLDivElement>(null);
  const chromeRef = useRef<HTMLDivElement>(null);
  const [revealKey, setRevealKey] = useState<string>();
  useNavToActivePathMapper('home', true);
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const selectedRoomId = useSelectedRoom();
  const createSelected = useHomeCreateSelected();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [joinPrompt, setJoinPrompt] = useState<{ returnFocusTo?: HTMLElement | null } | null>(
    null
  );
  const rooms = useHomeRoomSections(selectedRoomId);
  const {
    allVisibleHomeRooms,
    unspaced,
    roomsCategoryId,
    roomsClosed,
    unspacedShownRoomIds,
    tree,
    listedRoomIds,
    roomOrder,
    sections,
    spaceGroups,
    shortcutRoomIds,
    onCategoryClick,
    onReorder,
  } = rooms;
  const directRooms = useDirectRooms();
  const homeAgents = useHomeAgents();
  const mDirect = useMDirectContent();
  const topAgentDmRoomIdRef = useRef<string | undefined>(undefined);
  const dmMetaVersion = useDirectSectionMetaVersion(directRooms, topAgentDmRoomIdRef);
  const trustVersion = useAgentTrustVersion();
  const { humanDms, agents, agentDmRoomIds } = useMemo(() => {
    void dmMetaVersion;
    void trustVersion;
    return splitHomeDirectSections(directRooms, homeAgents, mDirect);
  }, [directRooms, homeAgents, mDirect, dmMetaVersion, trustVersion]);
  const topAgentDmRoomId = agents[0]?.dmRoom?.roomId;
  useLayoutEffect(() => {
    topAgentDmRoomIdRef.current = topAgentDmRoomId;
  }, [topAgentDmRoomId]);

  const tabRoomIds = useMemo(
    () => ({
      rooms: allVisibleHomeRooms,
      dms: humanDms.map((room) => room.roomId),
      agents: agentDmRoomIds,
    }),
    [allVisibleHomeRooms, humanDms, agentDmRoomIds]
  );
  const selectedTab: HomeList | undefined = selectedRoomId
    ? tabRoomIds.agents.includes(selectedRoomId)
      ? 'agents'
      : tabRoomIds.dms.includes(selectedRoomId)
        ? 'dms'
        : 'rooms'
    : createSelected
      ? 'rooms'
      : undefined;
  const [{ tab: savedTab, filters, destination }, setBrowsing] = useAtom(
    homeBrowsingAtom(client, userId)
  );
  const navigated =
    !destination ||
    destination.routeKey !== routeKey ||
    destination.tab !== selectedTab ||
    destination.roomId !== selectedRoomId;
  const tab = navigated && selectedTab ? selectedTab : savedTab;
  useLayoutEffect(() => {
    if (!navigated) return;
    if (selectedTab) {
      // A thread open in the already-visible Rooms list (e.g. from the dock) shouldn't
      // scroll that independent list back to the thread's room.
      const keepPosition =
        selectedTab === 'rooms' &&
        savedTab === 'rooms' &&
        getRoomSearchParams(new URLSearchParams(search)).threadId !== undefined;
      setRevealKey(keepPosition ? undefined : routeKey);
    }
    // A navigation (including the palette reopening the same URL) supersedes a query that
    // hides its destination. Typing or switching tabs by hand never changes the open room.
    let nextFilters = filters;
    if (
      selectedTab === 'dms' &&
      !humanDms.some(
        (room) =>
          room.roomId === selectedRoomId && dmMatches(room, normalizeFilter(filters.dms))
      )
    ) {
      nextFilters = { ...filters, dms: '' };
    } else if (
      selectedTab === 'agents' &&
      !agents.some(
        (agent) =>
          agent.dmRoom?.roomId === selectedRoomId &&
          agentMatches(agent, normalizeFilter(filters.agents))
      )
    ) {
      nextFilters = { ...filters, agents: '' };
    }
    setBrowsing({
      tab,
      filters: nextFilters,
      destination: { routeKey, tab: selectedTab, roomId: selectedRoomId },
    });
  }, [
    agents,
    filters,
    humanDms,
    navigated,
    routeKey,
    savedTab,
    search,
    selectedRoomId,
    selectedTab,
    setBrowsing,
    tab,
  ]);
  const selectedRoom = selectedRoomId ? client.getRoom(selectedRoomId) : undefined;
  const query = tab === 'rooms' ? '' : normalizeFilter(filters[tab]);
  const visibleDms = tab === 'dms' ? humanDms.filter((room) => dmMatches(room, query)) : [];
  const visibleAgents =
    tab === 'agents' ? agents.filter((agent) => agentMatches(agent, query)) : [];
  const activeRoomIds =
    tab === 'rooms'
      ? shortcutRoomIds
      : tab === 'dms'
        ? visibleDms.map((room) => room.roomId)
        : visibleAgents.flatMap((agent) => (agent.dmRoom ? [agent.dmRoom.roomId] : []));
  const allMarkReadRoomIds = useMemo(
    () => mergeSearchRoomSources(tabRoomIds.rooms, tabRoomIds.dms, tabRoomIds.agents),
    [tabRoomIds]
  );

  const homeRoomPath = useCallback(
    (roomId: string) => getHomeRoomPath(getCanonicalAliasOrRoomId(client, roomId)),
    [client]
  );
  useRoomListShortcuts(activeRoomIds, selectedRoomId, homeRoomPath);
  const { createSpace: canCreateSpace } = useOfferedRailButtons();
  const openCreateSpace = useOpenCreateSpaceModal();
  const handleCreateSpace = () => openCreateSpace(undefined, { navigateOnCreate: false });
  const addRoomsMenu = useHomeAddRoomsMenu({
    onCreate: () => void navigate(getHomeCreatePath()),
    onJoin: (opener) => setJoinPrompt({ returnFocusTo: opener }),
    onCreateSpace: canCreateSpace ? handleCreateSpace : undefined,
  });
  const hasUnspacedRooms = unspaced.length > 0;
  const isEmptyHome =
    !hasUnspacedRooms &&
    spaceGroups.length === 0 &&
    humanDms.length === 0 &&
    agents.length === 0;
  const [pendingCreatedSpaceId, setPendingCreatedSpaceId] = useState<string>();
  const createSpaceModalOpen = useCreateSpaceModalState() !== undefined;
  const readyCreatedSpaceId =
    pendingCreatedSpaceId &&
    !createSpaceModalOpen &&
    sections.some((section) => section.spaceId === pendingCreatedSpaceId)
      ? pendingCreatedSpaceId
      : undefined;
  useEffect(() => {
    const scroll = listScrollRef.current;
    if (!readyCreatedSpaceId || !scroll) return;
    // Let the dialog's own restoration run first if its opener survived the initial sync.
    const timer = window.setTimeout(() => {
      setPendingCreatedSpaceId(undefined);
      const { activeElement, body } = scroll.ownerDocument;
      if (activeElement && activeElement !== body && activeElement.isConnected) return;
      const categoryId = makeNavCategoryId('home', 'space', readyCreatedSpaceId);
      const targets = [
        ...scroll.querySelectorAll<HTMLElement>(
          'button[data-category-id^="home|space|"], [data-home-room-action="new-space"]'
        ),
      ];
      const target =
        targets.find((element) => element.dataset.categoryId === categoryId) ?? targets[0];
      const name = target?.parentElement?.querySelector<HTMLElement>('[data-space-focus]');
      (name ?? target)?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [readyCreatedSpaceId]);

  const people = (list: HomePeopleList) => {
    const commonProps = {
      homeRoomPath,
      selectedRoomId,
      notificationPreferences,
      filtered: Boolean(query),
    };
    return list === 'dms' ? (
      <HomeDirectSection visibleRooms={visibleDms} {...commonProps} />
    ) : (
      <HomeAgentsSection visibleAgents={visibleAgents} {...commonProps} />
    );
  };

  return (
    <PageNav label={t('nav.home')}>
      {joinPrompt && (
        <JoinAddressPrompt
          returnFocusTo={joinPrompt.returnFocusTo}
          onOpen={(roomIdOrAlias, viaServers, eventId) => {
            setJoinPrompt(null);
            void navigate(getJoinedHomeRoomPath(roomIdOrAlias, viaServers, eventId));
          }}
          onCancel={() => setJoinPrompt(null)}
        />
      )}
      {addRoomsMenu.popover}
      <HomeHeader
        roomIds={allMarkReadRoomIds}
        sort={tab === 'rooms' && hasUnspacedRooms ? roomOrder : undefined}
      />
      <NavCategory ref={chromeRef} className={homeSectionsCss.TopNavCategory}>
        {!phone && <CommandPaletteSearchField className={searchFieldCss.NavSearchField} />}
        <NavItem radii="400" variant="Background">
          <NavLink className={homeSectionsCss.AllThreadsLink} to={THREADS_PATH}>
            <HomeActionRowContent
              icon={Icons.Thread}
              label={t('home.recent.allThreads')}
              quiet={false}
            />
          </NavLink>
        </NavItem>
        <HomeListTabs
          prefix={tabsId}
          active={tab}
          roomIds={tabRoomIds}
          onSelect={(list) => {
            setBrowsing((state) => ({ ...state, tab: list }));
            setRevealKey(undefined);
          }}
        />
        {tab !== 'rooms' && (
          <HomePeopleFilter
            list={tab}
            count={tab === 'dms' ? visibleDms.length : visibleAgents.length}
            value={filters[tab]}
            onChange={(value) => {
              setBrowsing((state) => ({
                ...state,
                filters: { ...state.filters, [tab]: value },
              }));
              const scroll = peopleScrollRef.current;
              if (scroll) scroll.scrollTop = 0;
            }}
          />
        )}
      </NavCategory>
      <div
        role="tabpanel"
        id={`${tabsId}-panel`}
        aria-labelledby={`${tabsId}-${tab}`}
        className={homeSectionsCss.ListPanel}
      >
        {tab !== 'rooms' ? (
          <HomePeoplePanel
            key={tab}
            list={tab}
            userId={userId}
            revealKey={revealKey}
            scrollRef={peopleScrollRef}
            selectedRoomId={selectedRoomId}
          >
            {people(tab)}
          </HomePeoplePanel>
        ) : (
          <HomeRoomsPanel
            rooms={rooms}
            userId={userId}
            selectedRoomId={selectedRoomId}
            listScrollRef={listScrollRef}
            revealKey={revealKey}
          >
            {(virtualizer) =>
              isEmptyHome ? (
                <NavEmptyLayout
                  icon={<Icon size="600" src={Icons.Hash} />}
                  title={
                    <Text size="H5" align="Center">
                      {t('nav.noRooms')}
                    </Text>
                  }
                  content={
                    <Text size="T300" align="Center">
                      {t('nav.noRoomsDescription')}
                    </Text>
                  }
                  options={
                    <NavCategory>
                      <HomeEmptyRoomAction
                        action="create"
                        icon={Icons.Plus}
                        label={t('nav.createRoom')}
                        selected={createSelected}
                        onSelect={() => void navigate(getHomeCreatePath())}
                      />
                      <HomeEmptyRoomAction
                        action="join"
                        icon={Icons.Link}
                        label={t('sharedUi.joinAddressPrompt.joinARoom')}
                        onSelect={() => setJoinPrompt({})}
                      />
                      {canCreateSpace && (
                        <HomeEmptyRoomAction
                          action="create-space"
                          icon={Icons.SpacePlus}
                          label={t('nav.createSpace')}
                          onSelect={() =>
                            openCreateSpace(undefined, {
                              navigateOnCreate: false,
                              onCreated: setPendingCreatedSpaceId,
                            })
                          }
                        />
                      )}
                    </NavCategory>
                  }
                />
              ) : (
                <div className={spaceSectionCss.SpaceSectionStack}>
                  <HomeUnspacedRoomsSection
                    roomsCategoryId={roomsCategoryId}
                    roomsClosed={roomsClosed}
                    listedRoomIds={listedRoomIds}
                    shownRoomIds={unspacedShownRoomIds}
                    selectedRoomId={selectedRoomId}
                    tree={tree}
                    roomOrder={roomOrder}
                    virtualizer={virtualizer}
                    addRoomsMenu={addRoomsMenu}
                    onCategoryClick={onCategoryClick}
                    roomPath={homeRoomPath}
                  />
                  {spaceGroups.map(({ id, kind, closed, roomIds, nodes }) => (
                    <NavCategory key={id} className={spaceSectionCss.SpaceSectionStack}>
                      <HomeSectionHeader
                        label={
                          kind === 'spaces'
                            ? t('commandPalette.sections.spaces')
                            : t('featureUi.homeNav.chatBridges')
                        }
                        categoryId={id}
                        closed={closed}
                        roomIds={roomIds}
                        selectedRoomId={selectedRoomId}
                        onCategoryClick={onCategoryClick}
                      />
                      {closed && selectedRoom && roomIds.includes(selectedRoom.roomId) && (
                        <RoomNavItem
                          room={selectedRoom}
                          selected
                          linkPath={homeRoomPath(selectedRoom.roomId)}
                          notificationMode={getRoomNotificationMode(
                            notificationPreferences,
                            selectedRoom.roomId
                          )}
                        />
                      )}
                      {!closed &&
                        nodes.map((node) => (
                          <SpaceRoomSection
                            key={node.section.categoryId}
                            section={node.section}
                            childNodes={node.children}
                            subtreeShownRoomIds={node.subtreeShownRoomIds}
                            spaceId={node.section.spaceId}
                            spaceIdOrAlias={node.section.spaceId}
                            selectedRoomId={selectedRoomId}
                            onCategoryClick={onCategoryClick}
                            onReorder={onReorder}
                            roomPath={getHomeRoomPath}
                            showOverview
                            quietUnread
                            pinMode="toggle"
                          />
                        ))}
                    </NavCategory>
                  ))}
                  {canCreateSpace && <HomeNewSpaceRow onCreateSpace={handleCreateSpace} />}
                </div>
              )
            }
          </HomeRoomsPanel>
        )}
      </div>
      <LiveThreadsDock chromeRef={chromeRef} />
    </PageNav>
  );
}
