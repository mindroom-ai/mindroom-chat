import { Fragment, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, PropsWithChildren, ReactNode } from 'react';
import { Box } from 'folds';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import {
  createPath,
  matchPath,
  NavigationType,
  UNSAFE_DataRouterContext,
  useLocation,
  useNavigate,
  useNavigationType,
} from 'react-router-dom';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { ClientEvent, ConnectionError, HTTPError, SyncState } from 'matrix-js-sdk';
import {
  roomAliasDirectoryQuery,
  roomAliasDirectoryVisitKey,
} from '../matrix/hooks/useRoomAliasDirectory';
import { useClientStartupContext } from '../matrix/ClientStartupContext';
import {
  resolveJoinedAlias,
  RoomRouteVisitContext,
  roomAliasVisit,
  type RouteAlias,
} from '../navigation/roomAliasVisit';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { canRenderRoutedRoom } from '../navigation/routeVisibility';
import { allRoomsAtom } from '../matrix/state/roomList';
import { bindRoomDestinationAlias } from '../navigation/destinationContext';
import { ROUTE_PARAM_SEGMENT, routeSegment } from '../navigation/useRoomRouteParams';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { rememberDirectoryViaServers } from '../matrix/directoryViaServers';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { getActiveSession, updateSessionLastPath } from '../matrix/session/sessions';
import { resolveSessionRestorePath } from '../routes/sessionRouteRestore';
import { readDestinationVisit } from '../routes/historyStack';
import { UI_DESTINATION_PATH } from '../routes/paths';
import { isConnectionsHandoff, isConnectionsPath } from '../routes/pathUtils';
import { isBundledApp } from '../lib/nativeShell';
import { isRecord } from '../lib/isRecord';
import { canonicalizeSessionPathname, routeAliases } from '../navigation/clientRouteRestore';
import { RUNTIME_NAVIGATION_PATHS } from '../../boot/serviceWorkerNavigation';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useInert } from '../lib/hooks/useInert';
import { clientStartupMarks } from '../lib/startupTimeline';
import { phoneLayerOpenAtom, phonePageElementAtom } from '../navigation/phoneNavDrawer';
import { PHONE_PAGE, PHONE_STAGE } from '../navigation/phonePageSlide';
import { NoticeSlot } from '../ui/noticeSlots';
import { PageSurface } from '../ui/page/floatingCards.css';
import * as css from './ClientLayout.css';

type ClientFrameProps = {
  nav: ReactNode;
  /** On phones, in place of `nav`: the bar above the page and the drawer the navigation is in. */
  phoneTopBar?: ReactNode;
  phoneNavDrawer?: ReactNode;
  /** Classes for the row of the rail and the page (the floating cards' shell). */
  className?: string;
  // Optional so `createElement(ClientLayout, { nav }, page)` can pass the page positionally.
  children?: ReactNode;
};

type ClientLayoutProps = ClientFrameProps & {
  /** Route-scoped chrome outside the frame's phone and desktop wrappers. */
  Chrome?: ComponentType<PropsWithChildren>;
  /** Keep the account shell inside the visit, including consumers outside the frame. */
  wrap?: (frame: ReactNode) => ReactNode;
  /** The wrapper stays mounted while an unresolved alias holds back the routed page. */
  renderPage?: (page: ReactNode, state: { waitingForAlias: boolean }) => ReactNode;
};

/**
 * The account that was active when the current history entry was opened, by the entry's key.
 * When the active account changes without a navigation (the active one logged out or was removed,
 * another tab switched accounts), the tab restores the next account's last route before showing
 * the signed-in frame for that account.
 */
let routeOpener: { key: string; sessionId: string } | undefined;

/** Pages the MindRoom runtime serves at this origin; the tab only passes through them. */
const isRuntimePassThroughPath = (pathname: string): boolean =>
  !isConnectionsPath(pathname) &&
  RUNTIME_NAVIGATION_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));

/** Shows and remembers the active account's route, replacing room aliases with room IDs. */
export function ClientLayout({
  children,
  renderPage,
  wrap = (content) => content,
  Chrome = Fragment,
  ...frame
}: ClientLayoutProps) {
  const mx = useMatrixClient();
  const store = useStore();
  const queryClient = useQueryClient();
  const { hasCompletedInitialSync } = useClientStartupContext();
  const activeSession = useActiveSession();
  const location = useLocation();
  const { hash, key, pathname, search, state } = location;
  const routedRoomIds = useAtomValue(allRoomsAtom);
  const navigate = useNavigate();
  const action = useNavigationType();
  // The router's own location, which leads the one rendered while an update waits.
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const sessionId = activeSession?.sessionId;

  const runtimePassThrough = isRuntimePassThroughPath(pathname);
  const restoringSession =
    !!sessionId &&
    !runtimePassThrough &&
    !!routeOpener &&
    routeOpener.key === key &&
    routeOpener.sessionId !== sessionId;
  const scope = roomAliasVisit(location, mx);
  const startVisit = () => ({
    scope,
    sessionId,
    addresses: (sessionId && !restoringSession ? routeAliases(pathname) : []).map((alias) => ({
      alias,
      localId: resolveJoinedAlias(mx, alias),
    })),
    failed: false,
  });
  const [current, setVisit] = useState(startVisit);
  const visit = current.scope === scope && current.sessionId === sessionId ? current : startVisit();
  const lookups = visit.addresses.filter(({ localId }) => !localId);
  const results = useQueries({
    queries: lookups.map(({ alias }) =>
      roomAliasDirectoryQuery(mx, scope, alias, { boundServers: true })
    ),
    combine: (queries) =>
      queries.map(({ data, isPaused, isFetching, refetch }) => ({
        data,
        isPaused,
        isFetching,
        refetch,
      })),
  });
  const failed =
    visit.failed || results.some(({ data, isPaused }) => isPaused || (data && 'error' in data));
  if (current !== visit || failed !== visit.failed) setVisit({ ...visit, failed });

  useEffect(() => {
    if (!hasCompletedInitialSync || !results.length) return undefined;
    const retry = () => {
      if (isClientDeactivated(mx) || (router && router.state.location.key !== key)) return;
      void queryClient.refetchQueries(
        {
          queryKey: roomAliasDirectoryVisitKey(scope),
          type: 'active',
          // Failures are query data, so the first settled answer gets at most one retry.
          predicate: ({ queryKey: [, , alias], state: { data, dataUpdateCount, fetchStatus } }) =>
            dataUpdateCount === 1 &&
            fetchStatus === 'idle' &&
            isRecord(data) &&
            (data.error instanceof ConnectionError ||
              (data.error instanceof HTTPError &&
                data.error.httpStatus !== undefined &&
                data.error.httpStatus >= 500 &&
                data.error.httpStatus < 600)) &&
            typeof alias === 'string' &&
            !resolveJoinedAlias(mx, alias),
        },
        { cancelRefetch: false }
      );
    };
    const onSync = (state: SyncState, previous: SyncState | null) => {
      if (state === SyncState.Syncing && previous !== state) retry();
    };
    mx.on(ClientEvent.Sync, onSync);
    // Either the first live sync or the directory failure can arrive last.
    if (mx.getSyncState() === SyncState.Syncing) retry();
    return () => {
      mx.removeListener(ClientEvent.Sync, onSync);
    };
  }, [hasCompletedInitialSync, key, mx, queryClient, results, router, scope]);

  let lookup = 0;
  const joinedAliases = new Map<string, string>();
  const aliases = new Map<string, RouteAlias>(
    visit.addresses.map(({ alias, localId }) => {
      const directory = localId ? undefined : results[lookup++];
      // An unresolved visit may acquire a joined room; an active Retry still owns the answer.
      const roomId =
        localId ??
        directory?.data?.answer?.room_id ??
        (directory?.data && 'error' in directory.data && !directory.isFetching
          ? resolveJoinedAlias(mx, alias)
          : undefined);
      if (failed && roomId && canRenderRoutedRoom(mx.getRoom(roomId), routedRoomIds))
        joinedAliases.set(alias, roomId);
      return [alias, { roomId, directory }];
    })
  );
  const pending = results.some(({ data, isPaused }) => !data && !isPaused);
  // Retrying a failed alias keeps that address until sync can show its room.
  const replaceAlias =
    aliases.size > 0 &&
    (failed
      ? joinedAliases.size === aliases.size
      : [...aliases.values()].every(({ roomId }) => roomId));
  const canonical = replaceAlias
    ? canonicalizeSessionPathname(pathname, (alias) => aliases.get(alias)?.roomId)
    : undefined;
  // Remember joined answers independently without replacing a visit that still needs Retry.
  const savedPathname =
    joinedAliases.size > 0 && !replaceAlias
      ? canonicalizeSessionPathname(pathname, (alias) => joinedAliases.get(alias))
      : pathname;
  // A local joined alias does not need to unmount the page through replacement.
  const waitingForAlias = pending || (lookups.length > 0 && !failed && replaceAlias);

  useEffect(() => {
    if (!sessionId || runtimePassThrough) return;
    if (restoringSession) {
      void navigate(resolveSessionRestorePath(getActiveSession()?.lastKnownPath), {
        replace: true,
      });
      return;
    }
    routeOpener = { key, sessionId };
    if (readDestinationVisit(state) || matchPath(UI_DESTINATION_PATH, pathname)) return;
    // The Connections chooser belongs to this visit, but Back from the portal restores Chat.
    if (isConnectionsPath(pathname) && isConnectionsHandoff(pathname, search, isBundledApp()))
      return;
    updateSessionLastPath(sessionId, `${savedPathname}${search}${hash}`);
  }, [
    sessionId,
    runtimePassThrough,
    restoringSession,
    pathname,
    savedPathname,
    search,
    hash,
    key,
    navigate,
    state,
  ]);

  useEffect(() => {
    if (router && router.state.location.key !== location.key) return undefined;
    for (const { data } of results) {
      if (data?.answer) rememberDirectoryViaServers(mx, data.answer.room_id, data.answer.servers);
    }
    if (!canonical) return undefined;
    let cancelled = false;
    // A joined room's own thread or lobby redirect takes priority over replacing the alias.
    queueMicrotask(() => {
      if (cancelled || (router && router.state.location.key !== location.key)) return;
      const { roomIdOrAlias: segment } = ROUTE_PARAM_SEGMENT;
      bindRoomDestinationAlias(
        store,
        location.state,
        routeSegment(location.pathname, segment),
        routeSegment(canonical, segment)
      );
      void navigate({ ...location, pathname: canonical }, { replace: true, state: location.state });
    });
    return () => {
      cancelled = true;
    };
  }, [canonical, location, mx, navigate, results, router, store]);

  // Keep HTTP success on this visit, or its exact replacement, until sync can open the room.
  const [join, setJoin] = useState<{
    mx: typeof mx;
    scope: string;
    roomId: string;
    to?: string;
    state: unknown;
  }>();
  if (
    join &&
    (join.scope !== scope || canRenderRoutedRoom(mx.getRoom(join.roomId), routedRoomIds))
  ) {
    const arrived =
      join.scope !== scope &&
      !restoringSession &&
      join.mx === mx &&
      action === NavigationType.Replace &&
      join.to === createPath(location) &&
      join.state === state;
    setJoin(arrived ? { ...join, scope, to: undefined } : undefined);
  }
  const joined = (roomId: string, next?: string) => {
    if (
      isClientDeactivated(mx) ||
      (router && (router.state.location.key !== key || router.state.navigation.state !== 'idle'))
    )
      return;
    const to = next && next !== pathname ? createPath({ pathname: next, search, hash }) : undefined;
    setJoin({ mx, scope, roomId, to, state });
    if (to) void navigate(to, { replace: true, state });
  };
  const cancelJoin = (roomId: string) => {
    setJoin((receipt) =>
      receipt?.scope === scope && receipt.roomId === roomId ? undefined : receipt
    );
  };

  // The outgoing route must not mount any of the next account's page or visit observers.
  if (restoringSession) return null;
  // Reserve a reading surface while the routed page cannot mount, without painting the gutters.
  const page =
    waitingForAlias && sessionId ? (
      <Box className={PageSurface} grow="Yes" aria-hidden />
    ) : (
      children
    );

  return (
    <RoomRouteVisitContext
      value={{
        aliases,
        settlingAlias: pending || replaceAlias,
        pendingJoin: join?.roomId,
        joined,
        cancelJoin,
      }}
    >
      {wrap(
        <Chrome>
          <ClientFrame {...frame}>
            {renderPage ? renderPage(page, { waitingForAlias }) : page}
          </ClientFrame>
        </Chrome>
      )}
    </RoomRouteVisitContext>
  );
}

function ClientFrame({ nav, phoneTopBar, phoneNavDrawer, className, children }: ClientFrameProps) {
  const mx = useMatrixClient();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const layerOpen = useAtomValue(phoneLayerOpenAtom);
  const pageRef = useRef<HTMLDivElement>(null);
  const setPhonePageElement = useSetAtom(phonePageElementAtom);
  useLayoutEffect(() => {
    setPhonePageElement(phone ? pageRef.current : null);
    return () => setPhonePageElement(null);
  }, [phone, setPhonePageElement]);
  useInert(pageRef, phone && layerOpen);
  useLayoutEffect(() => {
    const mark = clientStartupMarks.get(mx);
    if (mark?.('shell.committed')) requestAnimationFrame(() => mark('shell.frame'));
  }, [mx]);

  // One tree on every screen size, so a phone turned sideways keeps the page mounted: the page's
  // wrapper draws no box beside the rail, and on phones holds the page below the top bar.
  return (
    <Box
      grow="Yes"
      direction={phone ? 'Column' : 'Row'}
      className={className}
      style={{ height: '100%', minHeight: 0, position: 'relative' }}
      {...(phone ? { [PHONE_STAGE]: '' } : {})}
    >
      {/* Where a notice floats without a room list beside the page: wider than a phone, over the
          top of the layout, first in reading order; on a phone, under the top bar. */}
      {!phone && <NoticeSlot place="page" />}
      {phone ? phoneTopBar : nav}
      {phone && <NoticeSlot place="page" phone covered={layerOpen} />}
      <div
        ref={pageRef}
        className={phone ? css.PhonePage : css.PassThrough}
        {...(phone ? { [PHONE_PAGE]: '' } : {})}
      >
        {children}
      </div>
      {phone && phoneNavDrawer}
    </Box>
  );
}
