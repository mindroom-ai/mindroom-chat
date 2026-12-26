import { useCallback } from 'react';
import { useAtomValue } from 'jotai';
import { useLocation, useNavigate } from 'react-router-dom';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { isDestinationReturnActive } from '../routes/historyStack';
import { coverNoticeSlotAtom } from '../ui/noticeSlots';
import { SWIPE_PRIORITY } from './interactiveSwipe';
import { useEdgeSwipeBack } from './useEdgeSwipeBack';

/** One fallback for pages without their own back-swipe stage. */
export function useDestinationReturnBack() {
  const location = useLocation();
  const navigate = useNavigate();
  const cover = useAtomValue(coverNoticeSlotAtom);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const back = useCallback(() => {
    void navigate(-1);
  }, [navigate]);
  useEdgeSwipeBack(back, phone && !cover && isDestinationReturnActive(location), {
    priority: SWIPE_PRIORITY.PAGE - 1,
  });
}
