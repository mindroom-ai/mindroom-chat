import { useCallback } from 'react';
import { useAtomValue, useStore } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { matchPath, useLocation, useNavigate, type Path } from 'react-router-dom';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  getCanonicalAliasOrRoomId,
  getCanonicalAliasRoomId,
  isEventId,
  isRoomAlias,
  isRoomId,
} from '../matrix/matrix';
import { createSessionId } from '../matrix/session/sessions';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { allRoomsAtom } from '../matrix/state/roomList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { getSpaceSearchRooms } from '../matrix/state/useSpaceSearchRooms';
import type { RoomToParents } from '../matrix/types/room';
import { getSpaceOpeningPagesAtom, type SpaceOpeningPage } from '../preferences/spaceOpeningPage';
import {
  getSpaceLobbyPath,
  getSpacePath,
  getSpaceRoomPath,
  getSpaceThreadsPath,
  joinPathComponent,
} from '../routes/pathUtils';
import {
  SPACE_LOBBY_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_SEARCH_PATH,
  SPACE_THREADS_PATH,
} from '../routes/paths';
import { useNavToActivePathAtom } from '../routes/useNavToActivePath';
import { ROUTE_PARAM_SEGMENT, routeSegment } from './useRoomRouteParams';

const resolveId = (client: MatrixClient, segment: string | undefined) => {
  if (!segment) return undefined;
  if (isRoomAlias(segment)) return getCanonicalAliasRoomId(client, segment);
  return isRoomId(segment) ? segment : undefined;
};

/** Focus a space without losing a valid conversation or reopening a room since moved or left. */
export function getFocusedSpacePath({
  client,
  spaceId,
  current,
  openingPage = 'resume',
  last,
  phone,
  joinedRoomIds,
  directs,
  parents,
}: {
  client: MatrixClient;
  spaceId: string;
  current: Path;
  openingPage?: SpaceOpeningPage;
  last: Path | undefined;
  phone: boolean;
  joinedRoomIds: string[];
  directs: Set<string>;
  parents: RoomToParents;
}): string {
  const spaceIdOrAlias = getCanonicalAliasOrRoomId(client, spaceId);
  if (openingPage === 'threads') return getSpaceThreadsPath(spaceIdOrAlias);
  if (openingPage === 'overview') return getSpaceLobbyPath(spaceIdOrAlias);

  const spacePath = getSpacePath(spaceIdOrAlias);
  const isSpacePath = (pathname: string) =>
    resolveId(client, routeSegment(pathname, ROUTE_PARAM_SEGMENT.spaceIdOrAlias)) === spaceId;
  const selected = isSpacePath(current.pathname);
  // The first tap on a different space takes a phone user to its list, not into a room.
  if (phone && !selected) return spacePath;

  const scopedRoom = (pathname: string) => {
    if (!matchPath(SPACE_ROOM_PATH, pathname)) return undefined;
    const id = resolveId(client, routeSegment(pathname, ROUTE_PARAM_SEGMENT.roomIdOrAlias));
    if (!id || !joinedRoomIds.includes(id) || !client.getRoom(id)) return undefined;
    const eventId = routeSegment(pathname, ROUTE_PARAM_SEGMENT.eventId) || undefined;
    if (eventId && !isEventId(eventId)) return undefined;
    if (getSpaceSearchRooms(client, spaceId, [id], directs, parents).length === 0) return undefined;
    return { id, eventId };
  };

  const currentSection = routeSegment(current.pathname, ROUTE_PARAM_SEGMENT.spaceIdOrAlias);
  const currentRoom =
    currentSection &&
    (['home', 'direct', 'threads', 'activity'].includes(currentSection) ||
      resolveId(client, currentSection))
      ? scopedRoom(current.pathname)
      : undefined;
  if (currentRoom) {
    if (selected) return joinPathComponent(current);
    return joinPathComponent({
      ...current,
      pathname: getSpaceRoomPath(
        spaceIdOrAlias,
        getCanonicalAliasOrRoomId(client, currentRoom.id),
        currentRoom.eventId
      ),
    });
  }

  const spacePage = (pathname: string) =>
    [SPACE_LOBBY_PATH, SPACE_SEARCH_PATH, SPACE_THREADS_PATH].some((pattern) =>
      matchPath(pattern, pathname)
    );
  if (selected && spacePage(current.pathname)) return joinPathComponent(current);
  if (
    last &&
    isSpacePath(last.pathname) &&
    (matchPath(SPACE_PATH, last.pathname) || spacePage(last.pathname) || scopedRoom(last.pathname))
  ) {
    return joinPathComponent(last);
  }
  return spacePath;
}

/** Shared by rail shortcuts and space names in the room list. */
export function useFocusSpace() {
  const client = useMatrixClient();
  const current = useLocation();
  const navigate = useNavigate();
  const store = useStore();
  const lastPaths = useNavToActivePathAtom();
  const openingPages = useAtomValue(
    getSpaceOpeningPagesAtom(createSessionId(client.getHomeserverUrl(), client.getSafeUserId()))
  );
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  return useCallback(
    (spaceId: string) => {
      const path = getFocusedSpacePath({
        client,
        spaceId,
        current,
        openingPage: openingPages.get(spaceId),
        last: store.get(lastPaths).get(spaceId),
        phone,
        joinedRoomIds: store.get(allRoomsAtom),
        directs: store.get(mDirectAtom),
        parents: store.get(roomToParentsAtom),
      });
      // A phone tap on the current room can still put away the drawer.
      if (phone || path !== joinPathComponent(current)) void navigate(path);
    },
    [client, current, lastPaths, navigate, openingPages, phone, store]
  );
}
