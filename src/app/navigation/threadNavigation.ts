import type { Location, NavigateOptions, NavigationType, Path } from 'react-router-dom';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { isRecord } from '../lib/isRecord';
import { isDesktopApp } from '../lib/nativeShell';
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
  type RoomThreadExitTarget,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import { decodeRouteParam, joinPathComponent } from '../routes/pathUtils';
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
  overviewCard?: RoomThreadExitTarget['overviewCard'];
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
  currentThreadId?: string;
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
  const spaceId = resolveKnownRoomId(mx, decodeRouteParam(page.pathname.split('/')[1] ?? ''));
  return spaceId ? { kind: 'space', spaceId } : undefined;
};

export const isRoomInOverviewIdentity = (
  room: Room,
  overview: ThreadOverviewIdentity | undefined,
  parents: RoomToParents,
  direct: ReadonlySet<string>
) =>
  !room.isSpaceRoom() &&
  (overview?.kind === 'all' ||
    (overview?.kind === 'space' &&
      !direct.has(room.roomId) &&
      isInSpace(parents, room.roomId, overview.spaceId)));

export const isRoomInThreadOverview = (
  { mx, roomToParents, directRooms }: Pick<OverviewRoute, 'mx' | 'roomToParents' | 'directRooms'>,
  roomId: string,
  overview: ThreadOverviewIdentity | undefined
) => {
  const room = mx.getRoom(roomId);
  return (
    !!room &&
    isJoinedRoom(room) &&
    isRoomInOverviewIdentity(room, overview, roomToParents, directRooms)
  );
};

export const currentThreadOverviewPath = (route: OverviewRoute, roomId: string) => {
  const path = joinPathComponent(route.location);
  return isRoomInThreadOverview(route, roomId, threadOverviewIdentity(route.mx, path))
    ? path
    : undefined;
};

const roomOnPage = (mx: MatrixClient, page: HistoryPage) =>
  resolveKnownRoomId(mx, decodeRouteParam(page.pathname.split('/')[2] ?? ''));

const threadOnPage = (page: HistoryPage) => new URLSearchParams(page.search).get('threadId');

const sameSession = (target: { sessionId?: string }, sessionId?: string) =>
  target.sessionId === undefined || target.sessionId === sessionId;

/** A recorded exit may lead to an overview that cannot host a kept thread. */
export const resolveRecordedOverviewOrigin = (
  { mx, location, currentThreadId }: Pick<OverviewRoute, 'mx' | 'location' | 'currentThreadId'>,
  sessionId: string | undefined,
  action?: NavigationType
) => {
  const roomId = roomOnPage(mx, location);
  const search = new URLSearchParams(location.search);
  const routedId = search.get('threadId');
  if (!roomId || !routedId) return undefined;
  const sameId = (id: string | null) => id === routedId || id === currentThreadId;
  const marked = getLocationRoomThreadExitTarget(location);
  const reply =
    !marked &&
    location.pathname.split('/')[3] &&
    search.get('focusEvent') !== '1' &&
    !isReturnToRoom(location.state);
  const history = reply ? historyAt(location, sessionId, action) : undefined;
  // A marked room open ends a run even if it opens the same thread again.
  const opening =
    history &&
    findHistoryOrigin(
      history,
      (page) =>
        !sameId(threadOnPage(page)) ||
        roomOnPage(mx, page) !== roomId ||
        (!!page.threadExitTarget && !page.threadExitTarget.returnToOrigin)
    );
  const target = marked ?? opening?.threadExitTarget;
  if (
    !target?.returnToOrigin ||
    !target.exitPath ||
    target.roomId !== roomId ||
    !sameId(target.threadId) ||
    !sameSession(target, sessionId)
  )
    return undefined;
  const page = historyPageOf(target.exitPath);
  if (!isThreadOverviewPage(page)) return undefined;
  const origin =
    history &&
    findHistoryOrigin(
      history,
      (entry) => entry.pathname === page.pathname && entry.search === page.search
    );
  if (!marked && !origin) return undefined;
  const index = getRouterHistoryIndex(globalThis.window?.history.state);
  const steps = origin?.steps ?? 1;
  // Old builds recorded no overview index. The same-thread run may be more than one entry.
  const overviewHistoryIndex =
    target.overviewHistoryIndex ??
    (index !== undefined && index >= steps ? index - steps : undefined);
  return { origin, target: { ...target, exitPath: target.exitPath, overviewHistoryIndex } };
};

export const getResolvingOverviewOrigin = (
  mx: MatrixClient,
  location: Location,
  sessionId: string | undefined
) => {
  const pending = getRoutedPendingThreadOrigin(location);
  if (!pending || !sameSession(pending, sessionId)) return undefined;
  const search = new URLSearchParams(location.search);
  if (
    search.get('threadId') ||
    search.get('focusEvent') === '1' ||
    isReturnToRoom(location.state)
  ) {
    return undefined;
  }
  if (roomOnPage(mx, location) !== pending.roomId) return undefined;
  const { eventId: _eventId, ...target } = pending;
  return target;
};

export const resolveOverviewOrigin = (
  route: OverviewRoute,
  roomId: string,
  sessionId: string | undefined,
  { action, replace }: { action?: NavigationType; replace?: boolean } = {}
) => {
  const pending = replace
    ? getResolvingOverviewOrigin(route.mx, route.location, sessionId)
    : undefined;
  const recorded = !pending ? resolveRecordedOverviewOrigin(route, sessionId, action) : undefined;
  const target = pending ?? recorded?.target;
  if (!target || (pending && pending.roomId !== roomId)) return undefined;
  const overview = threadOverviewIdentity(route.mx, target.exitPath);
  if (
    !isRoomInThreadOverview(route, target.roomId, overview) ||
    (target.roomId !== roomId && !isRoomInThreadOverview(route, roomId, overview))
  )
    return undefined;
  return { overview, target: { ...target, returnToOrigin: true } };
};

const resolveSameRoomOrigin = (route: OverviewRoute, roomId: string, sessionId?: string) => {
  // An overview can be a Back destination even when it cannot host a kept thread.
  const overview = resolveRecordedOverviewOrigin(route, sessionId)?.target;
  if (overview?.roomId === roomId) return overview;
  const { mx, location } = route;
  const target = getLocationRoomThreadExitTarget(location);
  return target &&
    !target.returnToOrigin &&
    target.roomId === roomId &&
    sameSession(target, sessionId) &&
    threadOnPage(location) === target.threadId &&
    roomOnPage(mx, location) === roomId
    ? target
    : undefined;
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
  const {
    returnToOrigin,
    preserveOverviewOrigin,
    preserveRoomOrigin,
    overviewCard,
    ...navigateOpts
  } = opts ?? {};
  const routerOpts: NavigateOptions | undefined = opts ? navigateOpts : undefined;
  const inheritedOverview =
    preserveOverviewOrigin && overviewRoute
      ? resolveOverviewOrigin(overviewRoute, roomId, getSessionId(), {
          replace: routerOpts?.replace,
        })?.target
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
  // An addressed reply in the same thread is the same visit. Keep its Back destination
  // without changing the caller's push/replace choice.
  const origin =
    inherited ??
    (() => {
      if (
        !eventId ||
        eventId === threadId ||
        !overviewRoute ||
        !location ||
        joinPathComponent(location) !== joinPathComponent(overviewRoute.location)
      )
        return undefined;
      const target = resolveSameRoomOrigin(overviewRoute, roomId, getSessionId());
      if (target?.threadId !== threadId || !target.exitPath) return undefined;
      if (target.returnToOrigin) return target;
      const exit = historyPageOf(target.exitPath);
      return roomOnPage(overviewRoute.mx, exit) === roomId && !threadOnPage(exit)
        ? target
        : undefined;
    })();
  const overviewHistoryIndex =
    !origin && push && returnToOrigin && location && isThreadOverviewPage(location)
      ? getRouterHistoryIndex(getHistoryState())
      : undefined;
  const exitTarget = origin
    ? { ...origin, roomId, threadId }
    : push
      ? {
          exitPath: location && joinPathComponent(location),
          roomId,
          threadId,
          useHistoryBack: !isNativeIOSDevice(),
          sessionId: getSessionId(),
          ...(returnToOrigin
            ? { returnToOrigin: true, ...(overviewCard && { overviewCard }) }
            : {}),
          ...(overviewHistoryIndex === undefined ? {} : { overviewHistoryIndex }),
        }
      : undefined;
  const nextOpts = exitTarget
    ? {
        ...routerOpts,
        ...(replaceInherited ? { replace: true } : {}),
        state: withRoomThreadExitTargetState(
          origin ? withoutPendingThreadOriginState(routerOpts?.state) : routerOpts?.state,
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
