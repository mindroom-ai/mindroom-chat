import { Activity, Suspense, useMemo, useState, type ReactNode } from 'react';
import {
  NavigationType,
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
} from 'react-router-dom';
import type { MatrixClient } from 'matrix-js-sdk';
import { PassivePeekContext } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { isRecord } from '../lib/isRecord';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../matrix/session/useSessionStore';
import * as css from '../navigation/liveUnderLayerStage.css';
import { canPlayLiveSlide } from '../navigation/phonePageSlide';
import { getResolvingOverviewOrigin } from '../navigation/threadNavigation';
import { useLiveUnderLayerStage } from '../navigation/useLiveUnderLayerStage';
import { historyPageOf, isAllThreadsPage, isThreadOverviewPage } from '../routes/historyStack';
import { decodeRouteParam, isRoomIdOrAliasSegment } from '../routes/pathUtils';
import { getLocationRoomThreadExitTarget } from '../routes/roomNavigateState';
import { useShortcut } from '../shortcuts/useShortcut';
import { AllThreadsPassiveContext } from '../threads/all/allThreadsPassiveContext';
import { AllThreadsUnderLayerContext } from '../threads/all/allThreadsUnderLayerContext';
import { PageMain } from '../ui/page/Page';

const isThreadReturningToAllThreads = (
  location: Location,
  mx: MatrixClient,
  sessionId?: string
): boolean => {
  const search = new URLSearchParams(location.search);
  const segments = location.pathname.split('/').filter(Boolean).map(decodeRouteParam);
  const [section = '', room = ''] = segments;
  if (
    (segments.length !== 2 && segments.length !== 3) ||
    !isRoomIdOrAliasSegment(room) ||
    (!['home', 'direct', 'activity', 'threads'].includes(section) &&
      !isRoomIdOrAliasSegment(section))
  ) {
    return false;
  }

  const target = search.get('threadId') ? getLocationRoomThreadExitTarget(location) : undefined;
  const origin =
    target?.returnToOrigin === true ? target : getResolvingOverviewOrigin(mx, location, sessionId);
  return (
    !!origin?.exitPath &&
    (origin.sessionId === undefined || origin.sessionId === sessionId) &&
    isAllThreadsPage(historyPageOf(origin.exitPath))
  );
};

/** On phones, keeps /threads/ live while reading a thread opened from it. */
export function AllThreadsStage({
  page,
  threads,
  waitingForAlias,
}: {
  page: ReactNode;
  threads: ReactNode;
  waitingForAlias: boolean;
}) {
  const mx = useMatrixClient();
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const sessionId = useActiveSession()?.sessionId;
  const active = isAllThreadsPage(location);
  const returnPath =
    sessionId !== undefined &&
    isRecord(location.state) &&
    location.state.roomShortcutSessionId === sessionId &&
    isThreadOverviewPage(location)
      ? location.state.roomShortcutReturnPath
      : undefined;
  const fromRoomShortcut = typeof returnPath === 'string';
  const shortcutOptions = { priority: 1 };
  // The Space list stays mounted, but its first visible room may have changed.
  useShortcut('previousRoom', () => fromRoomShortcut, fromRoomShortcut, shortcutOptions);
  useShortcut(
    'nextRoom',
    () => {
      if (!fromRoomShortcut) return false;
      void navigate(returnPath);
      return true;
    },
    fromRoomShortcut,
    shortcutOptions
  );
  const [warm, setWarm] = useState(active);
  const [previous, setPrevious] = useState({ active, phone, sessionId });
  const [slidingForward, setSlidingForward] = useState(false);

  const keepParked =
    phone &&
    warm &&
    previous.sessionId === sessionId &&
    isThreadReturningToAllThreads(location, mx, sessionId);
  if (active !== previous.active || phone !== previous.phone || sessionId !== previous.sessionId) {
    setPrevious({ active, phone, sessionId });
    if (active || !keepParked) {
      setWarm(active);
      setSlidingForward(false);
    } else if (
      previous.phone &&
      previous.active &&
      navigationType !== NavigationType.Pop &&
      canPlayLiveSlide()
    ) {
      setSlidingForward(true);
    }
  } else if (!active && warm && !keepParked) {
    setWarm(false);
    setSlidingForward(false);
  }

  const stage = useLiveUnderLayerStage({
    phone,
    active,
    warm,
    slidingForward,
    setSlidingForward,
    deferForwardSlide: waitingForAlias,
    allowPeek: !waitingForAlias,
  });
  const { enterLivePeek, isSlideOwningThread } = stage;
  const underLayer = useMemo(
    () => ({
      enterLiveAllThreadsPeek: enterLivePeek,
      isAllThreadsSlideOwningThread: isSlideOwningThread,
    }),
    [enterLivePeek, isSlideOwningThread]
  );
  return (
    <AllThreadsUnderLayerContext value={phone ? underLayer : null}>
      <div
        ref={stage.stageRef}
        className={phone ? css.Stage : css.PassThrough}
        data-all-threads-stage={phone ? '' : undefined}
      >
        {!active && (
          <div
            ref={stage.overRef}
            className={phone ? css.ActiveLayer : css.PassThrough}
            data-all-threads-outlet-layer={phone ? '' : undefined}
          >
            {page}
          </div>
        )}
        {stage.mountUnder && (
          <div
            ref={stage.underRef}
            className={phone ? (active ? css.ActiveLayer : css.ParkedUnderLayer) : css.PassThrough}
            aria-hidden={!active || undefined}
            data-all-threads-layer="threads"
          >
            <PageMain active={active}>
              <PassivePeekContext.Provider value={stage.parked}>
                <AllThreadsPassiveContext.Provider value={stage.parked && stage.peeking}>
                  <Activity mode={stage.underVisible ? 'visible' : 'hidden'}>
                    <Suspense fallback={null}>{threads}</Suspense>
                  </Activity>
                </AllThreadsPassiveContext.Provider>
              </PassivePeekContext.Provider>
            </PageMain>
          </div>
        )}
      </div>
    </AllThreadsUnderLayerContext>
  );
}
