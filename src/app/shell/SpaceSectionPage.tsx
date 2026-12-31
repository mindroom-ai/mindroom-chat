import { Activity, Suspense, use, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import {
  Outlet,
  useLocation,
  useMatch,
  useNavigationType,
  type Location,
  type NavigationType,
} from 'react-router-dom';
import { PassivePeekContext } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useSpace } from '../matrix/hooks/useSpace';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import type { RoomToParents } from '../matrix/types/room';
import {
  getResolvingOverviewOrigin,
  isRoomInThreadOverview,
  resolveRecordedOverviewOrigin,
  threadOverviewIdentity,
} from '../navigation/threadNavigation';
import { canPlayLiveSlide } from '../navigation/phonePageSlide';
import { useLiveUnderLayerStage } from '../navigation/useLiveUnderLayerStage';
import * as css from '../navigation/liveUnderLayerStage.css';
import { historyPageOf, isSpaceThreadsPage } from '../routes/historyStack';
import { SPACE_ROOM_PATH, SPACE_THREADS_PATH } from '../routes/paths';
import { getSpaceThreadsSearchParams } from '../routes/pathSearchParam';
import { decodeRouteParam } from '../routes/pathUtils';
import { getLocationRoomThreadExitTarget } from '../routes/roomNavigateState';
import { SpacePageRoot } from '../sidebar/Navigation';
import { CollapsiblePageNav } from '../sidebar/ResizablePageNav';
import { Space } from '../sidebar/space/Space';
import { SpaceUnderLayerContext } from '../spaces/spaceUnderLayerContext';
import { SecondThreadOverviewHost } from '../room/SecondThreadOverviewHost';
import { SpaceThreadsPage } from '../spaces/threads/SpaceThreadsPage';
import { AllThreadsPassiveContext } from '../threads/all/allThreadsPassiveContext';

type SpaceThreadsVisit = {
  space: Room;
  mx: MatrixClient;
  sessionId: string | undefined;
  search: string;
  key: number;
};

const isThreadReturningToSpaceThreads = (
  location: Location,
  { space, mx, sessionId, search }: SpaceThreadsVisit,
  roomToParents: RoomToParents,
  directRooms: ReadonlySet<string>,
  desktopAction?: NavigationType
): boolean => {
  const inThread = !!new URLSearchParams(location.search).get('threadId');
  const target = !inThread
    ? undefined
    : desktopAction
      ? resolveRecordedOverviewOrigin({ mx, location }, sessionId, desktopAction)?.target
      : getLocationRoomThreadExitTarget(location);
  const pending = !inThread ? getResolvingOverviewOrigin(mx, location, sessionId) : undefined;
  const origin =
    target?.returnToOrigin && (target.sessionId === undefined || target.sessionId === sessionId)
      ? target
      : pending;
  if (!origin?.exitPath) return false;
  const page = historyPageOf(origin.exitPath);
  if (!isSpaceThreadsPage(page) || (desktopAction && page.search !== search)) return false;

  const [spaceSegment = ''] = page.pathname.split('/').filter(Boolean).map(decodeRouteParam);
  const routeSpaceSegment = decodeRouteParam(location.pathname.split('/')[1] ?? '');
  const spaceAddresses = [
    space.roomId,
    space.getCanonicalAlias(),
    routeSpaceSegment,
    ...(space.getAltAliases?.() ?? []),
  ];
  if (!spaceAddresses.includes(spaceSegment)) return false;
  const scope = { mx, roomToParents, directRooms };
  if (!desktopAction) {
    // Keep the phone's recorded-origin rule and its existing pending-link resolution.
    return (
      !pending ||
      isRoomInThreadOverview(scope, pending.roomId, threadOverviewIdentity(mx, pending.exitPath))
    );
  }
  return (
    !getSpaceThreadsSearchParams(new URLSearchParams(page.search)).needsYouOutside &&
    isRoomInThreadOverview(scope, origin.roomId, {
      kind: 'space',
      spaceId: space.roomId,
    })
  );
};

function SpaceThreadsRenderGate({
  pending,
  toolbarVisit,
}: {
  pending: Promise<never> | undefined;
  toolbarVisit: number;
}) {
  if (pending) use(pending);
  return <SpaceThreadsPage toolbarVisit={toolbarVisit} />;
}

function SpaceThreadsParkingBoundary({
  dormant,
  toolbarVisit,
}: {
  dormant: boolean;
  toolbarVisit: number;
}) {
  // Hidden Activity disconnects effects but still renders. Suspend only the list, with a
  // promise scoped to this keyed visit that the gate stops reading when the list is visible.
  const [pending] = useState(() => new Promise<never>(() => {}));
  return (
    <Suspense fallback={null}>
      <SpaceThreadsRenderGate pending={dormant ? pending : undefined} toolbarVisit={toolbarVisit} />
    </Suspense>
  );
}

/**
 * A space with its navigation; it remembers the page open in that space.
 * Parks the same Layer 0 only for a thread returning to this list. Only phones can reveal
 * the parked list for a slide or an edge swipe.
 * Keeps a single stable `<Outlet />` tree across phone/desktop rotation so staged thread drafts
 * are never unmounted on orientation change.
 */
export function SpaceSectionPage() {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const space = useSpace();
  const mx = useMatrixClient();
  const roomToParents = useAtomValue(roomToParentsAtom);
  const directRooms = useAtomValue(mDirectAtom);
  const sessionId = useActiveSession()?.sessionId;
  const location = useLocation();
  const navigationType = useNavigationType();
  const isOnSpaceThreads = useMatch(SPACE_THREADS_PATH) !== null;
  const isOnSpaceRoom = useMatch(SPACE_ROOM_PATH) !== null;

  // Never eagerly mount SpaceThreadsPage on a cold reload directly inside a thread.
  const [visit, setVisit] = useState<SpaceThreadsVisit | undefined>(() =>
    isOnSpaceThreads ? { mx, space, sessionId, search: location.search, key: 0 } : undefined
  );
  const [prevRoute, setPrevRoute] = useState({ isOnSpaceThreads, phone, toolbarVisit: 0 });
  const [slidingForward, setSlidingForward] = useState(false);

  const sameScope = visit?.space === space && visit.mx === mx && visit.sessionId === sessionId;
  const keepParked = useMemo(
    () =>
      !isOnSpaceThreads &&
      isOnSpaceRoom &&
      sameScope &&
      isThreadReturningToSpaceThreads(
        location,
        visit,
        roomToParents,
        directRooms,
        phone ? undefined : navigationType
      ),
    [
      directRooms,
      isOnSpaceRoom,
      isOnSpaceThreads,
      location,
      navigationType,
      phone,
      roomToParents,
      sameScope,
      visit,
    ]
  );
  if (isOnSpaceThreads) {
    const sameSearch = visit?.search === location.search;
    const reuse = sameScope && (prevRoute.isOnSpaceThreads || phone || sameSearch);
    if (!reuse || !sameSearch) {
      setVisit({
        mx,
        space,
        sessionId,
        search: location.search,
        key: reuse ? visit.key : (visit?.key ?? 0) + 1,
      });
    }
  } else if (visit && !keepParked) {
    setVisit(undefined);
  }
  if (prevRoute.isOnSpaceThreads !== isOnSpaceThreads || prevRoute.phone !== phone) {
    // A desktop park keeps cards and committed filters, not the toolbar's drafts or focus.
    const resetToolbar =
      !phone &&
      (keepParked || (isOnSpaceThreads && !prevRoute.isOnSpaceThreads && prevRoute.phone));
    setPrevRoute({
      isOnSpaceThreads,
      phone,
      toolbarVisit: prevRoute.toolbarVisit + (resetToolbar ? 1 : 0),
    });
    setSlidingForward(
      phone && keepParked && prevRoute.phone && prevRoute.isOnSpaceThreads && canPlayLiveSlide()
    );
  } else if (!keepParked && slidingForward) {
    setSlidingForward(false);
  }

  const stage = useLiveUnderLayerStage({
    phone,
    active: isOnSpaceThreads,
    warm: keepParked,
    slidingForward,
    setSlidingForward,
    parkOnDesktop: true,
  });
  const { hasWarmUnder, enterLivePeek, isSlideOwningThread } = stage;
  const contextValue = useMemo(
    () => ({
      hasWarmSpaceThreads: hasWarmUnder,
      enterLiveSpaceThreadsPeek: enterLivePeek,
      isSpaceSlideOwningThread: isSlideOwningThread,
    }),
    [hasWarmUnder, enterLivePeek, isSlideOwningThread]
  );
  const outlet = useMemo(() => <Outlet />, []);

  return (
    <SpacePageRoot
      nav={
        <CollapsiblePageNav>
          <Space />
        </CollapsiblePageNav>
      }
    >
      <SpaceUnderLayerContext.Provider value={phone ? contextValue : null}>
        <div
          ref={stage.stageRef}
          className={phone ? css.Stage : css.PassThrough}
          data-space-section-stage={phone ? space.roomId : undefined}
        >
          {stage.mountUnder && (
            <div
              ref={stage.underRef}
              className={
                !phone ? css.PassThrough : isOnSpaceThreads ? css.ActiveLayer : css.ParkedUnderLayer
              }
              aria-hidden={!isOnSpaceThreads || undefined}
              data-space-threads-layer={phone ? '' : undefined}
            >
              <PassivePeekContext.Provider value={stage.parked}>
                <AllThreadsPassiveContext.Provider value={stage.parked && stage.peeking}>
                  <Activity key={visit?.key} mode={stage.underVisible ? 'visible' : 'hidden'}>
                    <SecondThreadOverviewHost>
                      <SpaceThreadsParkingBoundary
                        dormant={!phone && !stage.underVisible}
                        toolbarVisit={prevRoute.toolbarVisit}
                      />
                    </SecondThreadOverviewHost>
                  </Activity>
                </AllThreadsPassiveContext.Provider>
              </PassivePeekContext.Provider>
            </div>
          )}
          {!isOnSpaceThreads && (
            <div
              ref={stage.overRef}
              className={phone ? css.ActiveLayer : css.PassThrough}
              data-space-outlet-layer={phone ? '' : undefined}
            >
              {outlet}
            </div>
          )}
        </div>
      </SpaceUnderLayerContext.Provider>
    </SpacePageRoot>
  );
}
