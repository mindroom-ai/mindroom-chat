import type { Location, NavigateOptions, Path } from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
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
  historyPageOf,
  isAllThreadsPage,
  isReturnToRoom,
  isSpaceThreadsPage,
  isThreadOverviewPage,
  returnToRoomState,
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
  const spaceId = resolveKnownRoomId(mx, decodeRouteParam(page.pathname.split('/')[1] ?? ''));
  return spaceId ? { kind: 'space', spaceId } : undefined;
};

export const isRoomInThreadOverview = (
  mx: MatrixClient,
  roomToParents: RoomToParents,
  directRooms: ReadonlySet<string>,
  targetRoomId: string,
  exitPath: string
): boolean => {
  const room = mx.getRoom(targetRoomId);
  if (!room || !isJoinedRoom(room) || room.isSpaceRoom()) return false;
  const overview = threadOverviewIdentity(mx, exitPath);
  return (
    overview?.kind === 'all' ||
    (overview?.kind === 'space' &&
      !directRooms.has(targetRoomId) &&
      isInSpace(roomToParents, targetRoomId, overview.spaceId))
  );
};

export const currentThreadOverviewPath = (
  { mx, roomToParents, directRooms, location }: OverviewRoute,
  roomId: string
): string | undefined => {
  const path = joinPathComponent(location);
  return isRoomInThreadOverview(mx, roomToParents, directRooms, roomId, path) ? path : undefined;
};

export const resolveInheritableOverviewOrigin = (
  { mx, roomToParents, directRooms, location }: OverviewRoute,
  targetRoomId: string,
  sessionId: string | undefined
): (RoomThreadExitTarget & { exitPath: string }) | undefined => {
  const target = getLocationRoomThreadExitTarget(location);
  if (
    target?.returnToOrigin !== true ||
    !target.exitPath ||
    (target.sessionId !== undefined && target.sessionId !== sessionId) ||
    new URLSearchParams(location.search).get('threadId') !== target.threadId ||
    resolveKnownRoomId(mx, decodeRouteParam(location.pathname.split('/')[2] ?? '')) !==
      target.roomId ||
    !isRoomInThreadOverview(mx, roomToParents, directRooms, targetRoomId, target.exitPath)
  ) {
    return undefined;
  }
  if (target.overviewHistoryIndex === undefined && typeof window !== 'undefined') {
    // Old builds replaced thread hops, leaving the overview one entry back.
    const index = getRouterHistoryIndex(window.history.state);
    if (index !== undefined && index > 0) {
      return { ...target, exitPath: target.exitPath, overviewHistoryIndex: index - 1 };
    }
  }
  return { ...target, exitPath: target.exitPath };
};

export const getResolvingOverviewOrigin = (
  mx: MatrixClient,
  location: Location,
  sessionId: string | undefined
) => {
  const pending = getRoutedPendingThreadOrigin(location);
  if (!pending || (pending.sessionId !== undefined && pending.sessionId !== sessionId))
    return undefined;
  const search = new URLSearchParams(location.search);
  if (
    search.get('threadId') ||
    search.get('focusEvent') === '1' ||
    isReturnToRoom(location.state)
  ) {
    return undefined;
  }
  const roomSegment = decodeRouteParam(location.pathname.split('/')[2] ?? '');
  return resolveKnownRoomId(mx, roomSegment) === pending.roomId ? pending : undefined;
};

const resolveReplacementOverviewOrigin = (
  route: OverviewRoute,
  roomId: string,
  sessionId: string | undefined
) => {
  const { location, mx, roomToParents, directRooms } = route;
  const pending = getResolvingOverviewOrigin(mx, location, sessionId);
  if (
    pending?.roomId === roomId &&
    isRoomInThreadOverview(mx, roomToParents, directRooms, roomId, pending.exitPath)
  ) {
    const { exitPath, useHistoryBack, sessionId, overviewHistoryIndex } = pending;
    return { exitPath, useHistoryBack, sessionId, overviewHistoryIndex, returnToOrigin: true };
  }
  return resolveInheritableOverviewOrigin(route, roomId, sessionId);
};

const resolveSameRoomOrigin = (
  { mx, location }: OverviewRoute,
  roomId: string,
  sessionId?: string
) => {
  const target = getLocationRoomThreadExitTarget(location);
  return target &&
    !target.returnToOrigin &&
    target.roomId === roomId &&
    (target.sessionId === undefined || target.sessionId === sessionId) &&
    new URLSearchParams(location.search).get('threadId') === target.threadId &&
    resolveKnownRoomId(mx, decodeRouteParam(location.pathname.split('/')[2] ?? '')) === roomId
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
  const { returnToOrigin, preserveOverviewOrigin, preserveRoomOrigin, ...navigateOpts } =
    opts ?? {};
  const routerOpts: NavigateOptions | undefined = opts ? navigateOpts : undefined;
  const inheritedOverview =
    preserveOverviewOrigin && overviewRoute
      ? (routerOpts?.replace ? resolveReplacementOverviewOrigin : resolveInheritableOverviewOrigin)(
          overviewRoute,
          roomId,
          getSessionId()
        )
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
