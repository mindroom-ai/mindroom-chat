import type { Location, NavigateOptions, NavigationType, Path } from 'react-router-dom';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { isRecord } from '../lib/isRecord';
import { isDesktopApp } from '../lib/nativeShell';
import { onNextFrame } from '../lib/nextPaint';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { getCanonicalAliasOrRoomId } from '../matrix/matrix';
import { getActiveSession } from '../matrix/session/sessions';
import { isInSpace } from '../matrix/state/spaceAncestors';
import type { RoomToParents } from '../matrix/types/room';
import { isMobileTouchPlatform, isNativeIOS } from '../native/nativeSso';
import {
  getLocationRoomThreadExitTarget,
  getPreviousThreadFrame,
  type PreviousThreadFrame,
  withPreviousThreadFrame,
  getRoomThreadExitTargetFromHistoryState,
  getRoutedPendingThreadOrigin,
  getRouterHistoryIndex,
  setRoomThreadExitTargetForHistoryState,
  withoutPendingThreadOriginState,
  type RoomThreadExitTarget,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import {
  decodeRouteParam,
  getHomeRoomPath,
  isRoomIdOrAliasSegment,
  joinPathComponent,
  withSearchParam,
} from '../routes/pathUtils';
import {
  findHistoryOrigin,
  historyAt,
  historyPageOf,
  isAllThreadsPage,
  isReturnToRoom,
  isSpaceThreadsPage,
  isThreadOverviewPage,
  returnToRoomState,
  showsRoom,
  type HistoryPage,
} from '../routes/historyStack';
import { getSpaceThreadsSearchParams } from '../routes/pathSearchParam';
import { isJoinedRoom } from './routeVisibility';
import { threadListOrderAt, withThreadListOrder, type ThreadListOrder } from './threadListOrder';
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
  /** Card order at open; passing the active order with replace steps within that visit. */
  listOrder?: ThreadListOrder;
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

const boundPreviousThread = (frame: PreviousThreadFrame, depth: number): PreviousThreadFrame => {
  const previous = depth > 1 ? getPreviousThreadFrame(frame.state) : undefined;
  return {
    ...frame,
    state: withPreviousThreadFrame(
      frame.state,
      previous && boundPreviousThread(previous, depth - 1)
    ),
  };
};

/** Capture the visit being left, not the route (possibly a room event) that will replace it. */
export const recordPreviousThread = (route: OverviewRoute, sessionId: string | undefined) => {
  const { mx, location } = route;
  const roomId = roomOnPage(mx, location);
  const routedId = threadOnPage(location);
  if (!roomId || !routedId || !sessionId || new URLSearchParams(location.search).has('forkAt'))
    return undefined;
  const threadId = route.currentThreadId ?? routedId;

  const marked = getLocationRoomThreadExitTarget(location);
  const target =
    marked?.roomId === roomId &&
    (marked.threadId === routedId || marked.threadId === threadId) &&
    sameSession(marked, sessionId)
      ? marked
      : undefined;
  const overview = resolveRecordedOverviewOrigin(route, sessionId)?.target;
  const addresses = [roomId, getCanonicalAliasOrRoomId(mx, roomId)];
  const history =
    overview || target?.useRecordedExit
      ? undefined
      : findHistoryOrigin(
          historyAt(location, sessionId),
          (page) => !showsRoom(page, addresses, [routedId, threadId])
        );
  const exit = overview ?? target;
  const state = withRoomThreadExitTargetState(location.state, {
    ...exit,
    roomId,
    threadId,
    sessionId,
    useHistoryBack: false,
    exitPath: history?.path ?? exit?.exitPath,
  });
  const path = withSearchParam(location.pathname.split('/').slice(0, 3).join('/'), { threadId });
  return boundPreviousThread({ roomId, threadId, path, sessionId, state }, 20);
};

export const resolvePreviousThread = (
  mx: MatrixClient,
  state: unknown,
  roomId: string,
  threadId: string,
  sessionId: string
) => {
  let frame = getPreviousThreadFrame(state);
  while (frame?.roomId === roomId && frame.threadId === threadId) {
    frame = getPreviousThreadFrame(frame.state);
  }
  if (!frame || frame.sessionId !== sessionId) return undefined;
  const room = mx.getRoom(frame.roomId);
  if (!room || !isJoinedRoom(room) || isKnownRedactedEventId(room, frame.threadId))
    return undefined;

  const [, space, address] = historyPageOf(frame.path).pathname.split('/').map(decodeRouteParam);
  let path = frame.path;
  const target = getRoomThreadExitTargetFromHistoryState({ usr: frame.state });
  let exitPath = target?.exitPath;
  if (space && isRoomIdOrAliasSegment(space)) {
    const spaceId = resolveKnownRoomId(mx, space);
    const spaceRoom = spaceId ? mx.getRoom(spaceId) : null;
    if (!isJoinedRoom(spaceRoom) || !spaceRoom?.isSpaceRoom()) {
      // A joined room also has a Home route. Its old Space wrapper would show a join page.
      path = withSearchParam(getHomeRoomPath(frame.roomId), { threadId: frame.threadId });
      if (exitPath) {
        const exit = historyPageOf(exitPath);
        const [, exitSpace, exitRoom, event] = exit.pathname.split('/').map(decodeRouteParam);
        // Keep an addressed room exit, but not an overview of a Space we can no longer show.
        if (exitSpace === space || (spaceId && resolveKnownRoomId(mx, exitSpace) === spaceId)) {
          const sameRoom =
            exitRoom === address || resolveKnownRoomId(mx, exitRoom) === frame.roomId;
          exitPath = sameRoom ? getHomeRoomPath(frame.roomId, event) + exit.search : undefined;
        }
      }
    }
  }
  return {
    ...frame,
    path,
    state: withRoomThreadExitTargetState(frame.state, {
      ...target,
      roomId: frame.roomId,
      threadId: frame.threadId,
      sessionId,
      exitPath,
      useHistoryBack: false,
      useRecordedExit: true,
    }),
  };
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
  phone?: boolean;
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
  phone = false,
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
    listOrder,
    ...navigateOpts
  } = opts ?? {};
  const routerOpts: NavigateOptions | undefined = opts ? navigateOpts : undefined;
  const inheritedOverview =
    preserveOverviewOrigin && overviewRoute
      ? resolveOverviewOrigin(overviewRoute, roomId, getSessionId(), {
          replace: routerOpts?.replace,
        })?.target
      : undefined;
  // A step keeps the recorded list origin, even if the Space's live room scope has changed.
  const listSource =
    listOrder &&
    routerOpts?.replace &&
    overviewRoute &&
    threadListOrderAt(overviewRoute.mx, overviewRoute.location.state) === listOrder
      ? getLocationRoomThreadExitTarget(overviewRoute.location)
      : undefined;
  const listOrigin =
    listSource &&
    overviewRoute &&
    resolveSameRoomOrigin(overviewRoute, listSource.roomId, getSessionId());
  if (listOrder && routerOpts?.replace && !listOrigin) return;
  const inherited =
    listOrigin ??
    inheritedOverview ??
    (preserveRoomOrigin && overviewRoute && routerOpts?.replace
      ? resolveSameRoomOrigin(overviewRoute, roomId, getSessionId())
      : undefined);
  const replaceInherited =
    inherited &&
    (!desktopThreadHistory ||
      ('threadId' in inherited && inherited.roomId === roomId && inherited.threadId === threadId));
  const push = !routerOpts?.replace && !replaceInherited;
  // An addressed reply in the same thread keeps its Back destination, even if that overview
  // cannot host a kept thread. Preserve the caller's push/replace choice for these ordinary jumps.
  const replyOrigin =
    !inherited &&
    eventId &&
    eventId !== threadId &&
    overviewRoute &&
    location &&
    joinPathComponent(location) === joinPathComponent(overviewRoute.location)
      ? resolveRecordedOverviewOrigin(overviewRoute, getSessionId())?.target
      : undefined;
  const origin =
    inherited ??
    (replyOrigin?.roomId === roomId && replyOrigin.threadId === threadId ? replyOrigin : undefined);
  const overviewHistoryIndex =
    !origin && push && returnToOrigin && location && isThreadOverviewPage(location)
      ? getRouterHistoryIndex(getHistoryState())
      : undefined;
  // Inherit the destination, not the fact that a swipe restored the source visit.
  const { useRecordedExit: _restored, ...originDestination }: Partial<RoomThreadExitTarget> =
    origin ?? {};
  const exitTarget = origin
    ? { ...originDestination, roomId, threadId, ...(listOrigin?.overviewCard && { overviewCard }) }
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
  let nextOpts = exitTarget
    ? {
        ...routerOpts,
        ...(replaceInherited ? { replace: true } : {}),
        state: withRoomThreadExitTargetState(
          listOrder && overviewRoute
            ? withThreadListOrder(overviewRoute.mx, routerOpts?.state, listOrder)
            : origin
              ? withoutPendingThreadOriginState(routerOpts?.state)
              : routerOpts?.state,
          exitTarget
        ),
      }
    : routerOpts;

  if (phone && overviewRoute && isNativeIOSDevice()) {
    const source = overviewRoute.location;
    const sourceThreadId = threadOnPage(source);
    const sourceFrame = getPreviousThreadFrame(source.state);
    const sourceRoomId = roomOnPage(overviewRoute.mx, source);
    const sameRoom = sourceRoomId === roomId;
    const settlingEvent =
      sameRoom && routerOpts?.replace && !sourceThreadId && !!source.pathname.split('/')[3];
    const sameThread = sourceThreadId === threadId || overviewRoute.currentThreadId === threadId;
    // A late-resolved reply in the thread we just left is the same visit, not a new hop.
    const selfLink =
      settlingEvent &&
      sourceFrame?.roomId === roomId &&
      sourceFrame.threadId === threadId &&
      sourceFrame.sessionId === getSessionId();
    const sameVisit =
      settlingEvent ||
      (sameThread && (routerOpts?.replace || (sameRoom && preserveOverviewOrigin)));
    const target = selfLink
      ? getRoomThreadExitTargetFromHistoryState({ usr: sourceFrame.state })
      : sameVisit
        ? getLocationRoomThreadExitTarget(source)
        : undefined;
    const restored =
      target?.useRecordedExit &&
      target.roomId === sourceRoomId &&
      (target.threadId === sourceThreadId || target.threadId === threadId) &&
      sameSession(target, getSessionId())
        ? target
        : undefined;
    const previous = sameVisit
      ? selfLink
        ? getPreviousThreadFrame(sourceFrame.state)
        : sourceFrame
      : !routerOpts?.replace && preserveOverviewOrigin
        ? recordPreviousThread(overviewRoute, getSessionId())
        : undefined;
    if (previous || restored) {
      const state = previous ? withPreviousThreadFrame(nextOpts?.state, previous) : nextOpts?.state;
      nextOpts = {
        ...nextOpts,
        state: restored
          ? withRoomThreadExitTargetState(state, { ...restored, roomId, threadId })
          : state,
      };
    }
  }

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
