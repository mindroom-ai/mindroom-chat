import { useLocation, useNavigate } from 'react-router-dom';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCanonicalAliasOrRoomId } from '../matrix/matrix';
import { ROUTE_PARAM_SEGMENT, routeSegment } from '../navigation/useRoomRouteParams';
import { getActivityRoomPath, withSearchParam } from '../routes/pathUtils';
import { useActivitySelected } from '../routes/useActivitySelected';

export type MessageReference = {
  room_id: string;
  event_id: string;
  thread_root_id?: string | null;
};

/** Open a message or reply beside Activity, even when its permalink is already selected. */
export function useOpenMessage(item: MessageReference, onNavigate?: () => void) {
  const mx = useMatrixClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const inActivity = useActivitySelected();
  return () => {
    const roomSegment = getCanonicalAliasOrRoomId(mx, item.room_id);
    const path = getActivityRoomPath(roomSegment, item.event_id);
    const threadId = item.thread_root_id;
    const jump = () => {
      void navigate(
        withSearchParam(
          path,
          threadId && threadId !== item.event_id ? { threadId } : { focusEvent: '1' }
        )
      );
    };
    onNavigate?.();
    if (!inActivity || routeSegment(pathname, ROUTE_PARAM_SEGMENT.eventId) !== item.event_id) {
      jump();
      return;
    }
    // As with a pinned message, clear the permalink so the timeline handles the jump again.
    void navigate(getActivityRoomPath(roomSegment), { replace: true });
    requestAnimationFrame(jump);
  };
}
