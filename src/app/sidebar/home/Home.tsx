import { useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { PageNav, PageNavContent } from '../../ui/page/Page';
import { NavCategory, NavItem, NavLink } from '../../ui/nav/NavItem';
import { CompactTouchNavRows } from '../../ui/nav/NavItem.css';
import { useRoomActionDialog } from '../../room/useRoomActionDialog';
import { JoinAddressPrompt } from '../../rooms/join/JoinAddressPrompt';
import { getJoinedHomeRoomPath } from '../../rooms/join/joinAddress';
import { mergeSearchRoomSources } from '../../matrix/state/useSpaceSearchRooms';
import { useRoomListShortcuts } from '../useRoomListShortcuts';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import { useHomeCreateSelected } from '../../routes/useHomeSelected';
import { makeNavScrollMemoryKey, useNavScrollPosition } from '../../ui/nav/navScrollMemory';
import { useRevealCurrentNavLink } from '../../ui/nav/useRevealCurrentNavLink';
import { useScrolledBeneath } from '../../ui/glass/useScrolledBeneath';
import { useRoomsNotificationPreferencesContext } from '../../matrix/hooks/useRoomsNotificationPreferences';
import { getCanonicalAliasOrRoomId } from '../../matrix/matrix';
import { LiveThreadsDock } from '../threads/LiveThreadsDock';
import { ListChrome, ListInset, ListNavigation } from '../ListNavigation.css';
import { SidebarSearchLauncher } from '../SidebarSearchLauncher';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { useDestinationPageLink } from '../../destinations/destinationNavigator';
import { HomeAgentsSection, HomeDirectSection } from './HomeDirectAndAgentSections';
import type { HomeSidebarAgent } from './homeDirectSections';
import {
  HomeListTabs,
  HomePeopleFilter,
  type HomeList,
  type HomePeopleList,
} from './HomeListControls';
import { AllThreadsIcon, HomeActionRowContent } from './HomeSectionChrome';
import * as homeSectionsCss from './HomeSections.css';
import { HomeHeader } from './HomeHeader';
import { HomeRoomsPane } from './HomeRoomsPane';
import { useHomeBrowsing } from './useHomeBrowsing';
import { useHomePeople } from './useHomePeople';
import { useHomeRoomSections } from './useHomeRoomSections';

const normalizeFilter = (value: string) => value.trim().toLocaleLowerCase();
const matches = (query: string, ...labels: Array<string | undefined>) =>
  !query || labels.some((label) => label?.toLocaleLowerCase().includes(query));
const dmMatches = (room: Room, query: string) =>
  matches(query, room.name, room.getAvatarFallbackMember?.()?.userId);
const agentMatches = ({ name, userId }: HomeSidebarAgent, query: string) =>
  matches(query, name, userId);

/** Keep the mounted panel's transient UI scoped to the account. */
export function Home() {
  const userId = useMatrixClient().getSafeUserId();
  return <HomeNavigation key={userId} userId={userId} />;
}

function HomeNavigation({ userId }: { userId: string }) {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const threads = useDestinationPageLink('page/threads');
  const tabsId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const chromeRef = useRef<HTMLDivElement>(null);
  const stickyChromeRef = useScrolledBeneath(chromeRef, true);
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  // Keep the sticky controls mounted. The active list starts only once its viewport exists.
  useLayoutEffect(() => setViewport(scrollRef.current), []);
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const selectedRoomId = useSelectedRoom();
  const createSelected = useHomeCreateSelected();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const [joinPrompt, setJoinPrompt] = useState<{ returnFocusTo?: HTMLElement | null } | null>(null);
  // People dialogs belong to Home because a live reply can move their room between tabs.
  const { dialog, showDialog } = useRoomActionDialog();
  const rooms = useHomeRoomSections(selectedRoomId);
  const { humanDms, agents, agentDmRoomIds } = useHomePeople();
  const isEmptyHome =
    rooms.unspaced.length === 0 &&
    rooms.sectionTree.length === 0 &&
    humanDms.length === 0 &&
    agents.length === 0;
  const tabRoomIds = useMemo(
    () => ({
      rooms: rooms.allVisibleHomeRooms,
      dms: humanDms.map((room) => room.roomId),
      agents: agentDmRoomIds,
    }),
    [rooms.allVisibleHomeRooms, humanDms, agentDmRoomIds]
  );
  // A new DM route can arrive before the joined-room list includes it.
  const selectedTab: HomeList | undefined = selectedRoomId
    ? tabRoomIds.agents.includes(selectedRoomId)
      ? 'agents'
      : tabRoomIds.dms.includes(selectedRoomId)
        ? 'dms'
        : rooms.joinedRoomSet.has(selectedRoomId)
          ? 'rooms'
          : undefined
    : createSelected
      ? 'rooms'
      : undefined;
  const { tab, filters, selectTab, setFilter, revealRoomId } = useHomeBrowsing({
    roomId: selectedTab ? selectedRoomId : undefined,
    tab: selectedTab,
    ready: viewport !== null,
    matchesFilter: (list, filter) => {
      const query = normalizeFilter(filter);
      return list === 'dms'
        ? humanDms.some((room) => room.roomId === selectedRoomId && dmMatches(room, query))
        : agents.some(
            (agent) => agent.dmRoom?.roomId === selectedRoomId && agentMatches(agent, query)
          );
    },
  });
  useNavScrollPosition(
    tab === 'rooms' || !viewport ? undefined : makeNavScrollMemoryKey(userId, `home-${tab}`),
    scrollRef
  );
  useRevealCurrentNavLink(viewport, tab === 'rooms' ? undefined : revealRoomId);
  const query = tab === 'rooms' ? '' : normalizeFilter(filters[tab]);
  const visibleDms = tab === 'dms' ? humanDms.filter((room) => dmMatches(room, query)) : [];
  const visibleAgents =
    tab === 'agents' ? agents.filter((agent) => agentMatches(agent, query)) : [];
  const activeRoomIds =
    tab === 'rooms'
      ? rooms.shortcutRoomIds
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
  useRoomListShortcuts(activeRoomIds, selectedRoomId, homeRoomPath, threads.to);
  const people = (list: HomePeopleList) => {
    const commonProps = {
      homeRoomPath,
      selectedRoomId,
      notificationPreferences,
      filtered: Boolean(query),
      showDialog,
    };
    return list === 'dms' ? (
      <HomeDirectSection visibleRooms={visibleDms} {...commonProps} />
    ) : (
      <HomeAgentsSection visibleAgents={visibleAgents} {...commonProps} />
    );
  };

  return (
    <PageNav label={t('nav.home')} className={ListNavigation}>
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
      <PageNavContent
        scrollRef={scrollRef}
        className={ListInset}
        header={
          <div ref={stickyChromeRef} className={ListChrome}>
            <HomeHeader
              roomIds={allMarkReadRoomIds}
              activityTimes={tab === 'rooms' && !isEmptyHome ? rooms.roomOrder : undefined}
            />
            <NavCategory className={homeSectionsCss.TopNavCategory}>
              <SidebarSearchLauncher phone={phone} />
              <NavItem radii="400" variant="Background" className={CompactTouchNavRows}>
                <NavLink className={homeSectionsCss.AllThreadsLink} {...threads}>
                  <HomeActionRowContent
                    icon={AllThreadsIcon}
                    label={t('home.recent.allThreads')}
                    quiet={false}
                  />
                </NavLink>
              </NavItem>
              <HomeListTabs
                prefix={tabsId}
                active={tab}
                roomIds={tabRoomIds}
                visibleFilteredRoomIds={query ? activeRoomIds : undefined}
                onSelect={selectTab}
              />
              {tab !== 'rooms' && (
                <HomePeopleFilter
                  list={tab}
                  count={tab === 'dms' ? visibleDms.length : visibleAgents.length}
                  value={filters[tab]}
                  onChange={(value) => {
                    setFilter(tab, value);
                    if (viewport) viewport.scrollTop = 0;
                  }}
                />
              )}
            </NavCategory>
          </div>
        }
      >
        <div
          role="tabpanel"
          id={`${tabsId}-panel`}
          aria-labelledby={`${tabsId}-${tab}`}
          className={homeSectionsCss.ListPanel}
        >
          {viewport &&
            (tab === 'rooms' ? (
              <HomeRoomsPane
                viewport={viewport}
                rooms={rooms}
                createSelected={createSelected}
                isEmptyHome={isEmptyHome}
                selectedRoomId={selectedRoomId}
                revealRoomId={revealRoomId}
                homeRoomPath={homeRoomPath}
                openJoin={(returnFocusTo) => setJoinPrompt({ returnFocusTo })}
              />
            ) : (
              people(tab)
            ))}
        </div>
      </PageNavContent>
      <LiveThreadsDock chromeRef={chromeRef} />
      {dialog}
    </PageNav>
  );
}
