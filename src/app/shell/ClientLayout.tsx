import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType, PropsWithChildren, ReactNode } from 'react';
import { Box } from 'folds';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import { matchPath, UNSAFE_DataRouterContext, useLocation, useNavigate } from 'react-router-dom';
import { useQueries } from '@tanstack/react-query';
import { roomAliasDirectoryQuery } from '../matrix/hooks/useRoomAliasDirectory';
import { RoomAliasVisitContext, roomAliasVisit } from '../navigation/roomAliasVisit';
import { RoomJoinHandoff } from '../navigation/RoomJoinHandoff';
import { resolveJoinedAlias } from '../navigation/useResolvedRoomIdOrAlias';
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
  const activeSession = useActiveSession();
  const location = useLocation();
  const { hash, key, pathname, search, state } = location;
  const routedRoomIds = useAtomValue(allRoomsAtom);
  const navigate = useNavigate();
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
  const startVisit = () => {
    const local = new Map<string, string>();
    const directory: string[] = [];
    for (const alias of sessionId && !restoringSession ? routeAliases(pathname) : []) {
      const roomId = resolveJoinedAlias(mx, alias);
      if (roomId) local.set(alias, roomId);
      else directory.push(alias);
    }
    return {
      location,
      mx,
      sessionId,
      scope: roomAliasVisit(location, mx),
      local,
      directory,
      failed: false,
    };
  };
  const [current, setVisit] = useState(startVisit);
  const visit =
    current.location === location && current.mx === mx && current.sessionId === sessionId
      ? current
      : startVisit();
  const { scope, local, directory } = visit;
  const results = useQueries({
    queries: directory.map((alias) => roomAliasDirectoryQuery(mx, scope, alias)),
    combine: (queries) => queries.map(({ data, isPaused }) => ({ data, isPaused })),
  });
  const failed =
    visit.failed || results.some(({ data, isPaused }) => isPaused || (data && 'error' in data));
  const resolution = useMemo(() => {
    const resolved = new Map<string, string | undefined>(local);
    const paused = new Set<string>();
    directory.forEach((alias, index) => {
      const result = results[index];
      resolved.set(alias, result?.data?.answer?.room_id);
      if (result?.isPaused && !result.data) paused.add(alias);
    });
    return { scope, local, resolved, paused };
  }, [results, directory, local, scope]);
  const { resolved } = resolution;

  if (current !== visit || failed !== visit.failed) setVisit({ ...visit, failed });

  const canonicalPathname = canonicalizeSessionPathname(pathname, (alias) => resolved.get(alias));
  const pending = results.some(({ data, isPaused }) => !data && !isPaused);
  // A failed address can be retried without replacing the unjoined preview's history entry.
  // Back to that alias is a new visit, not an instruction to reopen the old directory result.
  const replaceAlias =
    canonicalPathname !== pathname &&
    resolved.size > 0 &&
    directory.every((alias) => {
      const roomId = resolved.get(alias);
      return roomId && (!failed || canRenderRoutedRoom(mx.getRoom(roomId), routedRoomIds));
    });
  // The known joined fast path stays mounted (including the composer) through replacement.
  const waitingForAlias = pending || (directory.length > 0 && !failed && replaceAlias);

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
    updateSessionLastPath(sessionId, `${canonicalPathname}${search}${hash}`);
  }, [
    canonicalPathname,
    sessionId,
    runtimePassThrough,
    restoringSession,
    pathname,
    search,
    hash,
    key,
    navigate,
    state,
  ]);

  useEffect(() => {
    if (!results.length || (router && router.state.location.key !== key)) return;
    // A late answer from an abandoned visit must not overwrite the active room's servers.
    results.forEach(({ data: result }) => {
      if (result?.answer) {
        rememberDirectoryViaServers(mx, result.answer.room_id, result.answer.servers);
      }
    });
  }, [results, key, mx, router]);

  useEffect(() => {
    if (!replaceAlias) return undefined;
    let cancelled = false;
    // The room can take a known alias straight into its thread, or a joined Space into its lobby.
    // Give that navigation priority even if the router's rendered location has not updated yet.
    queueMicrotask(() => {
      if (cancelled || (router && router.state.location.key !== key)) return;
      const { roomIdOrAlias: segment } = ROUTE_PARAM_SEGMENT;
      bindRoomDestinationAlias(
        store,
        state,
        routeSegment(pathname, segment),
        routeSegment(canonicalPathname, segment)
      );
      void navigate(`${canonicalPathname}${search}${hash}`, { replace: true, state });
    });
    return () => {
      cancelled = true;
    };
  }, [
    canonicalPathname,
    replaceAlias,
    pathname,
    search,
    hash,
    key,
    state,
    navigate,
    router,
    store,
  ]);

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
    <RoomAliasVisitContext value={resolution}>
      {wrap(
        <Chrome>
          <ClientFrame {...frame}>
            <RoomJoinHandoff>
              {renderPage ? renderPage(page, { waitingForAlias }) : page}
            </RoomJoinHandoff>
          </ClientFrame>
        </Chrome>
      )}
    </RoomAliasVisitContext>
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
