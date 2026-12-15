import type { Location, NavigateOptions, NavigationType, Path } from 'react-router-dom';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { isRecord } from '../lib/isRecord';
import { isDesktopApp } from '../lib/nativeShell';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { onNextFrame } from '../lib/nextPaint';
import { getActiveSession } from '../matrix/session/sessions';
import { isInSpace } from '../matrix/state/spaceAncestors';
import type { RoomToParents } from '../matrix/types/room';
import { isMobileTouchPlatform, isNativeIOS } from '../native/nativeSso';
import {
  getLocationRoomThreadExitTarget,
  getRoomThreadExitTargetFromHistoryState,
  getRoutedPendingThreadOrigin,
  getRouterHistoryIndex,
  setRoomThreadExitTargetForHistoryState,
  withoutPendingThreadOriginState,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import { joinPathComponent } from '../routes/pathUtils';
import {
  findHistoryOrigin,
  historyAt,
  historyPageOf,
  isAllThreadsPage,
  isReturnToRoom,
  isSpaceThreadsPage,
  isThreadOverviewPage,
  returnToRoomState,
  type HistoryPage,
} from '../routes/historyStack';
import { getSpaceThreadsSearchParams } from '../routes/pathSearchParam';
import { isJoinedRoom } from './routeVisibility';
import { resolveKnownRoomId } from './useResolvedRoomIdOrAlias';
import { routeSegment, ROUTE_PARAM_SEGMENT } from './useRoomRouteParams';

export type NavigateRoomThreadDirect = (
  roomId: string,
  threadId: string,
  eventId?: string,
  opts?: NavigateOptions
) => void;

export type NavigateRoomThreadOptions = NavigateOptions & {
  returnToOrigin?: boolean;
  preserveOverviewOrigin?: boolean;
  preserveRoomOrigin?: boolean;
};

/** Electron has browser history controls at any width; phones keep a one-step swipe/Back. */
export const useDesktopThreadHistory = (): boolean => {
  const screenSize = useScreenSizeContext();
  return isDesktopApp() || (screenSize !== ScreenSize.Mobile && !isMobileTouchPlatform());
};

type OverviewRoute = {
  mx: MatrixClient;
  roomToParents: RoomToParents;
  directRooms: ReadonlySet<string>;
  location: Location;
};

export type ThreadOverviewIdentity = { kind: 'all' } | { kind: 'space'; spaceId: string };

/** The same overview regardless of its filters, search, or the alias used for a Space. */
export const threadOverviewIdentity = (
  mx: MatrixClient,
  path: string
): ThreadOverviewIdentity | undefined => {
  const page = historyPageOf(path);
  if (isAllThreadsPage(page)) return { kind: 'all' };
  if (
    !isSpaceThreadsPage(page) ||
    getSpaceThreadsSearchParams(new URLSearchParams(page.search)).needsYouOutside
  )
    return undefined;
  const spaceId = resolveKnownRoomId(mx, routeSegment(page.pathname, ROUTE_PARAM_SEGMENT.spaceIdOrAlias));
  return spaceId ? { kind: 'space', spaceId } : undefined;
};

export const isRoomInOverviewIdentity = (
  room: Room,
  overview: ThreadOverviewIdentity | undefined,
  parents: RoomToParents,
  direct: ReadonlySet<string>
) => !room.isSpaceRoom() && (overview?.kind === 'all' ||
  (overview?.kind === 'space' && !direct.has(room.roomId) && isInSpace(parents, room.roomId, overview.spaceId)));

const eligibleOverview = ({ mx, roomToParents, directRooms }: Omit<OverviewRoute, 'location'>,
  roomId: string, exitPath: string) => {
  const room = mx.getRoom(roomId);
  const overview = threadOverviewIdentity(mx, exitPath);
  return room && isJoinedRoom(room) && isRoomInOverviewIdentity(room, overview, roomToParents, directRooms)
    ? overview : undefined;
};

export const isRoomInThreadOverview = (
  mx: MatrixClient,
  roomToParents: RoomToParents,
  directRooms: ReadonlySet<string>,
  roomId: string,
  exitPath: string
) => !!eligibleOverview({ mx, roomToParents, directRooms }, roomId, exitPath);

export const currentThreadOverviewPath = (
  { mx, roomToParents, directRooms, location }: OverviewRoute,
  roomId: string
): string | undefined => {
  const path = joinPathComponent(location);
  return isRoomInThreadOverview(mx, roomToParents, directRooms, roomId, path) ? path : undefined;
};

const roomOnPage = (mx: MatrixClient, page: HistoryPage) =>
  resolveKnownRoomId(mx, routeSegment(page.pathname, ROUTE_PARAM_SEGMENT.roomIdOrAlias));

const threadOnPage = (page: HistoryPage) => new URLSearchParams(page.search).get('threadId');

const sameSession = (target: { sessionId?: string }, sessionId?: string) =>
  target.sessionId === undefined || target.sessionId === sessionId;

export const resolveInheritableOverviewOrigin = (
  route: OverviewRoute,
  targetRoomId: string,
  sessionId: string | undefined,
  action?: NavigationType
) => {
  const { mx, location } = route;
  const roomId = roomOnPage(mx, location);
  const routedId = threadOnPage(location);
  if (!roomId || !routedId) return undefined;
  let target = getLocationRoomThreadExitTarget(location);
  // Only resolve an aliasing thread id when the route alone cannot establish identity.
  const room = target?.threadId !== routedId ? mx.getRoom(roomId) : null;
  const rootId = room && resolveCanonicalThreadRootId(room, routedId);
  const sameThreadId = (id: string | null) => id !== null && (id === routedId || id === rootId);
  let steps = 1;
  if (!target && routeSegment(location.pathname, ROUTE_PARAM_SEGMENT.eventId) &&
      !isReturnToRoom(location.state) && new URLSearchParams(location.search).get('focusEvent') !== '1') {
    // The unmarked reply belongs to an already recorded run of this thread. A marked room
    // open ends that run even if it names the same thread.
    const history = historyAt(location, sessionId, action);
    target = findHistoryOrigin(history, (page) =>
      !sameThreadId(threadOnPage(page)) || roomOnPage(mx, page) !== roomId ||
      (!!page.threadExitTarget && !page.threadExitTarget.returnToOrigin)
    )?.threadExitTarget;
    if (!target?.exitPath) return undefined;
    const { pathname, search } = historyPageOf(target.exitPath);
    const origin = findHistoryOrigin(history, (page) => page.pathname === pathname && page.search === search);
    if (!origin) return undefined;
    steps = origin.steps;
  }
  if (target?.returnToOrigin !== true || !target.exitPath || !sameSession(target, sessionId) ||
      target.roomId !== roomId || !sameThreadId(target.threadId)) return undefined;
  const overview = eligibleOverview(route, roomId, target.exitPath);
  const destination = mx.getRoom(targetRoomId);
  if (!overview || (targetRoomId !== roomId && (!destination || !isJoinedRoom(destination) ||
      !isRoomInOverviewIdentity(destination, overview, route.roomToParents, route.directRooms)))) return undefined;
  const index = getRouterHistoryIndex(typeof window === 'undefined' ? undefined : window.history.state);
  return { overview, target: { ...target, exitPath: target.exitPath,
    // Old builds left no overview index. Count the intervening entries for an unmarked reply.
    overviewHistoryIndex: target.overviewHistoryIndex ?? (index !== undefined && index >= steps ? index - steps : undefined),
  } };
};

export const getResolvingOverviewOrigin = (
  mx: MatrixClient,
  location: Location,
  sessionId: string | undefined
) => {
  const pending = getRoutedPendingThreadOrigin(location);
  if (!pending || !sameSession(pending, sessionId))
    return undefined;
  const search = new URLSearchParams(location.search);
  if (
    search.get('threadId') ||
    search.get('focusEvent') === '1' ||
    isReturnToRoom(location.state)
  ) {
    return undefined;
  }
  return roomOnPage(mx, location) === pending.roomId ? pending : undefined;
};

export const resolveOverviewOrigin = (
  route: OverviewRoute,
  roomId: string,
  sessionId: string | undefined,
  action?: NavigationType
) => {
  const pending = getResolvingOverviewOrigin(route.mx, route.location, sessionId);
  if (pending?.roomId !== roomId) return resolveInheritableOverviewOrigin(route, roomId, sessionId, action);
  const { exitPath, useHistoryBack, sessionId: originSession, overviewHistoryIndex } = pending;
  const overview = eligibleOverview(route, roomId, exitPath);
  return overview && { overview, target: { exitPath, useHistoryBack,
    sessionId: originSession, overviewHistoryIndex, returnToOrigin: true } };
};

const resolveSameRoomOrigin = ({ mx, location }: OverviewRoute, roomId: string, sessionId?: string) => {
  const target = getLocationRoomThreadExitTarget(location);
  return target && !target.returnToOrigin && target.roomId === roomId && sameSession(target, sessionId) &&
    threadOnPage(location) === target.threadId && roomOnPage(mx, location) === roomId ? target : undefined;
};

export type RoomThreadNavigationOptions = {
  roomId: string;
  threadId: string;
  eventId?: string;
  opts?: NavigateRoomThreadOptions;
  navigateRoomThreadDirect: NavigateRoomThreadDirect;
  location?: Path;
  overviewRoute?: OverviewRoute;
  desktopThreadHistory?: boolean;
  getHistoryState?: () => unknown;
  replaceHistoryState?: (state: unknown) => void;
  schedule?: (callback: () => void) => void;
  isNativeIOSDevice?: () => boolean;
  /** The active account, which the exit target records as the one that opened the thread. */
  getSessionId?: () => string | undefined;
};

export const navigateToRoomThread = ({
  roomId,
  threadId,
  eventId,
  opts,
  navigateRoomThreadDirect,
  location,
  overviewRoute,
  desktopThreadHistory = false,
  getHistoryState = () => window.history.state,
  replaceHistoryState = (state) => window.history.replaceState(state, ''),
  schedule = onNextFrame,
  isNativeIOSDevice = isNativeIOS,
  getSessionId = () => getActiveSession()?.sessionId,
}: RoomThreadNavigationOptions): void => {
  const { returnToOrigin, preserveOverviewOrigin, preserveRoomOrigin, ...navigateOpts } =
    opts ?? {};
  const routerOpts: NavigateOptions | undefined = opts ? navigateOpts : undefined;
  const inheritedOverview =
    preserveOverviewOrigin && overviewRoute
      ? (routerOpts?.replace ? resolveOverviewOrigin : resolveInheritableOverviewOrigin)(
          overviewRoute,
          roomId,
          getSessionId()
        )?.target
      : undefined;
  const inherited =
    inheritedOverview ??
    (preserveRoomOrigin && overviewRoute && routerOpts?.replace
      ? resolveSameRoomOrigin(overviewRoute, roomId, getSessionId())
      : undefined);
  const replaceInherited =
    inherited &&
    (!desktopThreadHistory ||
      ('threadId' in inherited && inherited.roomId === roomId && inherited.threadId === threadId));
  const push = !routerOpts?.replace && !replaceInherited;
  const overviewHistoryIndex =
    !inherited && push && returnToOrigin && location && isThreadOverviewPage(location)
      ? getRouterHistoryIndex(getHistoryState())
      : undefined;
  const exitTarget = inherited
    ? { ...inherited, roomId, threadId }
    : push
      ? {
          exitPath: location && joinPathComponent(location),
          roomId,
          threadId,
          useHistoryBack: !isNativeIOSDevice(),
          sessionId: getSessionId(),
          ...(returnToOrigin ? { returnToOrigin: true } : {}),
          ...(overviewHistoryIndex === undefined ? {} : { overviewHistoryIndex }),
        }
      : undefined;
  const nextOpts = exitTarget
    ? {
        ...routerOpts,
        ...(replaceInherited ? { replace: true } : {}),
        state: withRoomThreadExitTargetState(
          inherited ? withoutPendingThreadOriginState(routerOpts?.state) : routerOpts?.state,
          exitTarget
        ),
      }
    : routerOpts;

  // A step back (the browser's Back) to the room at an event, when that is the page left here,
  // stays the room: the event may be in this thread, and would open it again.
  const marked = push && location && returnToRoomState(location, roomId, getHistoryState());
  try {
    if (marked) replaceHistoryState(marked);
  } catch {
    // A browser may refuse the write (WebKit limits them): the thread opens all the same.
  }
  navigateRoomThreadDirect(roomId, threadId, eventId, nextOpts);

  // Canonicalization can also carry an explicit target in state. Cache only the target the
  // router actually committed: a later navigation may have already replaced this entry.
  const target = getRoomThreadExitTargetFromHistoryState({ usr: nextOpts?.state });
  if (target?.roomId !== roomId || target.threadId !== threadId) return;
  schedule(() => {
    const historyState = getHistoryState();
    const committed = isRecord(historyState)
      ? getRoomThreadExitTargetFromHistoryState({ usr: historyState.usr })
      : undefined;
    if (committed && JSON.stringify(committed) === JSON.stringify(target)) {
      setRoomThreadExitTargetForHistoryState(historyState, committed);
    }
  });
};
