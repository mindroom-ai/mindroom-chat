import {
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { ComponentType, PropsWithChildren, ReactNode } from 'react';
import { Box } from 'folds';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import {
  matchPath,
  NavigationType,
  UNSAFE_DataRouterContext,
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
} from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { roomAliasDirectoryQuery } from '../matrix/hooks/useRoomAliasDirectory';
import { RoomAliasVisitContext, roomAliasVisit } from '../navigation/useResolvedRoomIdOrAlias';
import { isJoinedRoom } from '../navigation/routeVisibility';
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
import {
  canonicalizeSessionPathname,
  pathnameContainsAliasRoute,
  resolveCanonicalizedRoute,
} from '../navigation/clientRouteRestore';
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

type AliasVisit = {
  location: Location;
  scope: string;
  needsDirectory: boolean;
  /** The path the shell resolved, including a replacement it has not committed yet. */
  resolved?: string;
};

type ClientLayoutProps = ClientFrameProps & {
  /** Route-scoped chrome outside the frame's phone and desktop wrappers. */
  Chrome?: ComponentType<PropsWithChildren>;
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
  Chrome = Fragment,
  ...frame
}: ClientLayoutProps) {
  const mx = useMatrixClient();
  const store = useStore();
  const activeSession = useActiveSession();
  const location = useLocation();
  const { hash, key, pathname, search, state } = location;
  const action = useNavigationType();
  const queryClient = useQueryClient();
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
  const hasAlias = !restoringSession && pathnameContainsAliasRoute(pathname);
  const acceptAlias = useCallback((roomId: string) => isJoinedRoom(mx.getRoom(roomId)), [mx]);
  const localPathname = canonicalizeSessionPathname(mx, pathname, acceptAlias);
  const startVisit = (): AliasVisit => ({
    location,
    scope: roomAliasVisit(location),
    needsDirectory: hasAlias && pathnameContainsAliasRoute(localPathname),
  });
  const [visit, setVisit] = useState(startVisit);
  if (visit.location !== location) {
    // Only the shell's own replacement shares this answer; a POP to an older key does not.
    const carriesAnswer =
      visit.resolved !== undefined &&
      action === NavigationType.Replace &&
      visit.resolved !== visit.location.pathname &&
      visit.resolved === pathname &&
      visit.location.search === search &&
      visit.location.hash === hash &&
      visit.location.state === state;
    setVisit(carriesAnswer ? { ...visit, location, needsDirectory: false } : startVisit());
  }
  // Known joined aliases keep the room mounted through replacement (and keep composer focus).
  // Once a visit needs the directory, late synced claims must not reveal a room while it waits.
  const waitingForAlias = visit.needsDirectory && visit.resolved !== pathname;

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
    updateSessionLastPath(sessionId, `${localPathname}${search}${hash}`);
  }, [
    localPathname,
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
    if (!sessionId || !hasAlias || visit.resolved !== undefined) return undefined;
    let cancelled = false;
    const lookup = (alias: string) =>
      queryClient.fetchQuery(roomAliasDirectoryQuery(mx, visit.scope, alias));
    resolveCanonicalizedRoute(mx, pathname, lookup, acceptAlias)
      .then(({ pathname: resolved, directoryVia }) => {
        if (cancelled) return;
        // A navigation since, which the page may not show yet, keeps its own address: a link's
        // redirect into its thread, or a step back to the entry the page load started on.
        if (router && router.state.location.key !== key) return;
        // Commit directory hints only once this visit is confirmed current, so an abandoned
        // alias lookup resolving late cannot overwrite the active room's routing servers.
        directoryVia.forEach(({ roomId, servers }) =>
          rememberDirectoryViaServers(mx, roomId, servers)
        );
        setVisit({ ...visit, resolved });
        // The same visit under the room's own address: what the entry says of it stays.
        if (resolved !== pathname) {
          const { roomIdOrAlias: segment } = ROUTE_PARAM_SEGMENT;
          bindRoomDestinationAlias(
            store,
            state,
            routeSegment(pathname, segment),
            routeSegment(resolved, segment)
          );
          void navigate(`${resolved}${search}${hash}`, { replace: true, state });
        }
      })
      .catch(() => {
        if (!cancelled) setVisit({ ...visit, resolved: pathname });
      });
    return () => {
      cancelled = true;
    };
  }, [
    mx,
    sessionId,
    hasAlias,
    pathname,
    search,
    hash,
    key,
    state,
    navigate,
    router,
    store,
    queryClient,
    acceptAlias,
    visit,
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
    <Chrome>
      <ClientFrame {...frame}>
        <RoomAliasVisitContext.Provider value={visit.scope}>
          {renderPage ? renderPage(page, { waitingForAlias }) : page}
        </RoomAliasVisitContext.Provider>
      </ClientFrame>
    </Chrome>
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
