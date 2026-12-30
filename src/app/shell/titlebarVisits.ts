import { useAtomValue } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation, type Location } from 'react-router-dom';
import { MAX_RECENT_THREADS } from '../event-store/threads/recentThreads';
import { getResolvedRecentThreadRootId } from '../event-store/threads/recentThreadSummaryUtils';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../matrix/state/roomList';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useSelectedRoomId } from '../navigation/roomAliasVisit';
import { ROUTE_PARAM_SEGMENT, routeSegment } from '../navigation/useRoomRouteParams';
import { isAllThreadsPage, isReturnToRoom, isSpaceThreadsPage } from '../routes/historyStack';
import { getSpaceThreadsSearchParams } from '../routes/pathSearchParam';
import { isRoomIdOrAliasSegment, matchesIndexPath } from '../routes/pathUtils';
import { SPACE_LOBBY_PATH, SPACE_PATH } from '../routes/paths';
import { getSameRoomForkAt, parseCrossRoomForkParams } from '../event-store/threads/threadFork';
import type { InRoomEventRoute } from '../timeline/inRoomEventRoute';

type Place =
  | { kind: 'overview'; roomId?: string }
  | { kind: 'spaceOverview'; roomId: string }
  | { kind: 'room'; roomId: string }
  | { kind: 'thread'; roomId: string; threadId: string };
export type TitlebarVisit = Place & { openedAt: number; summaryText?: string };
export const titlebarPlaceKey = (place: Place) =>
  JSON.stringify([place.kind, place.roomId, place.kind === 'thread' ? place.threadId : null]);

const joinedRoom = (mx: MatrixClient, id: string | undefined) => {
  const room = id ? mx.getRoom(id) : null;
  return room && isJoinedRoom(room) ? room : undefined;
};

function useTitlebarPlace(
  mx: MatrixClient,
  location: Location,
  inRoomEventRoute: InRoomEventRoute | undefined
): Place | undefined {
  const { pathname } = location;
  const section = routeSegment(pathname, ROUTE_PARAM_SEGMENT.spaceIdOrAlias) ?? '';
  const roomSegment = routeSegment(pathname, ROUTE_PARAM_SEGMENT.roomIdOrAlias) ?? '';
  const spaceId = useSelectedRoomId(isRoomIdOrAliasSegment(section) ? section : undefined);
  const roomId = useSelectedRoomId(isRoomIdOrAliasSegment(roomSegment) ? roomSegment : undefined);
  if (isAllThreadsPage(location)) return { kind: 'overview' };
  const space = joinedRoom(mx, spaceId);
  if (
    space?.isSpaceRoom() &&
    (matchesIndexPath(pathname, SPACE_PATH) || matchesIndexPath(pathname, SPACE_LOBBY_PATH))
  ) {
    return { kind: 'spaceOverview', roomId: space.roomId };
  }
  if (space?.isSpaceRoom() && isSpaceThreadsPage(location)) {
    return getSpaceThreadsSearchParams(new URLSearchParams(location.search)).needsYouOutside
      ? undefined
      : { kind: 'overview', roomId: space.roomId };
  }
  if (
    !roomId ||
    !(
      space?.isSpaceRoom() ||
      ['home', 'direct', 'threads', 'activity'].includes(section.toLowerCase())
    )
  ) {
    return undefined;
  }
  const room = joinedRoom(mx, roomId);
  if (!room || room.isSpaceRoom()) return undefined;
  const search = new URLSearchParams(location.search);
  if (getSameRoomForkAt(search)) return undefined;
  const threadId = search.get('threadId');
  if (threadId) {
    return {
      kind: 'thread',
      roomId: room.roomId,
      threadId: getResolvedRecentThreadRootId(room, threadId),
    };
  }
  const forkDraft = parseCrossRoomForkParams(
    {
      threadId,
      forkRoom: search.get('forkRoom'),
      forkThread: search.get('forkThread'),
      forkAt: search.get('forkAt'),
    },
    room.roomId
  );
  if (forkDraft) return undefined;

  // Until the timeline has resolved a bare permalink it can still redirect into a thread.
  const eventId = routeSegment(pathname, ROUTE_PARAM_SEGMENT.eventId);
  if (
    eventId &&
    search.get('focusEvent') !== '1' &&
    !isReturnToRoom(location.state) &&
    !(inRoomEventRoute?.roomId === room.roomId && inRoomEventRoute.eventId === eventId)
  ) {
    return undefined;
  }
  return { kind: 'room', roomId: room.roomId };
}

/** Room and overview visits supplement the account's existing thread recents. No second disk store. */
export function useTitlebarVisits(inRoomEventRoute: InRoomEventRoute | undefined) {
  const mx = useMatrixClient();
  const location = useLocation();
  // Recheck the route when a room joins or leaves, without polling or fetching aliases.
  useAtomValue(allRoomsAtom);
  const place = useTitlebarPlace(mx, location, inRoomEventRoute);
  const key = place && titlebarPlaceKey(place);
  const previous = useRef<string>(undefined);
  const [visits, setVisits] = useState<TitlebarVisit[]>([]);
  useLayoutEffect(() => {
    if (key === previous.current) return;
    previous.current = key;
    if (!place || place.kind === 'thread') return;
    const visit = { ...place, openedAt: Date.now() };
    setVisits((current) => {
      const preceding = current.filter((entry) => titlebarPlaceKey(entry) !== key);
      return [visit, ...preceding].slice(0, MAX_RECENT_THREADS);
    });
  }, [key, place]);
  return { visits, currentKey: key };
}
