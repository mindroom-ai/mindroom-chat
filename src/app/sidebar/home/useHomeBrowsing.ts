import { useLayoutEffect } from 'react';
import { atom, useAtom, type PrimitiveAtom } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { useLocation } from 'react-router-dom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getHomeRoomReveal, type HomeRoomReveal } from '../../routes/roomNavigateState';
import type { HomeList, HomePeopleList } from './HomeListControls';

type HomeDestination = { routeKey: string; tab?: HomeList; roomId?: string };
type HomeFilters = Record<HomePeopleList, string>;

export type HomeBrowsingState = {
  tab: HomeList;
  filters: HomeFilters;
  destination?: HomeDestination;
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

export function reconcileHomeBrowsing(
  saved: HomeBrowsingState,
  destination: HomeDestination,
  intent: HomeRoomReveal,
  matchesFilter: (tab: HomePeopleList, filter: string) => boolean
): { browsing: HomeBrowsingState; revealRoomId?: string } {
  const { routeKey, roomId, tab } = destination;
  const previous = saved.destination;
  const sameDestination = previous?.roomId === roomId && previous?.tab === tab;
  if (sameDestination && previous?.routeKey === routeKey) return { browsing: saved };
  if (sameDestination && intent !== 'reveal') return { browsing: { ...saved, destination } };

  // Navigation supersedes a query that hides its destination. Browsing alone never does.
  const filters =
    tab && tab !== 'rooms' && !matchesFilter(tab, saved.filters[tab])
      ? { ...saved.filters, [tab]: '' }
      : saved.filters;
  return {
    browsing: { tab: tab ?? saved.tab, filters, destination },
    revealRoomId: intent === 'preserve' ? undefined : roomId,
  };
}

export function useHomeBrowsing({
  roomId,
  tab,
  ready,
  matchesFilter,
}: Omit<HomeDestination, 'routeKey'> & {
  ready: boolean;
  matchesFilter: (tab: HomePeopleList, filter: string) => boolean;
}) {
  const client = useMatrixClient();
  const { key: routeKey, state: routeState } = useLocation();
  const [saved, setBrowsing] = useAtom(homeBrowsingAtom(client, client.getSafeUserId()));
  const intent = getHomeRoomReveal(routeState);
  const { browsing, revealRoomId } = reconcileHomeBrowsing(
    saved,
    { routeKey, tab, roomId },
    intent,
    matchesFilter
  );
  useLayoutEffect(() => {
    // A route's reveal belongs to the attached pane, not the first render before it can scroll.
    if (ready && browsing !== saved) setBrowsing(browsing);
  }, [ready, browsing, saved, setBrowsing]);

  return {
    ...browsing,
    revealRoomId,
    // Across tabs, the newly mounted filter may not be included in scroll padding yet.
    centerReveal: intent === 'reveal' && saved.tab !== browsing.tab,
    selectTab: (tab: HomeList) => setBrowsing((state) => ({ ...state, tab })),
    setFilter: (tab: HomePeopleList, value: string) =>
      setBrowsing((state) => ({ ...state, filters: { ...state.filters, [tab]: value } })),
  };
}
