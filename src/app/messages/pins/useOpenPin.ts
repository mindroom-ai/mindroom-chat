import { useSearchParams } from 'react-router-dom';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useRoomRouteParams } from '../../navigation/useRoomRouteParams';

/** Jump to a room message in the room and a thread reply in its thread, even on a repeat jump. */
export function useOpenPin(roomId: string) {
  const { navigateRoom, navigateRoomFocusEvent, navigateRoomThread } = useRoomNavigate();
  const { eventId: routedEventId } = useRoomRouteParams();
  const [search] = useSearchParams();
  return (eventId: string, threadRootId?: string) => {
    if (threadRootId && threadRootId !== eventId) {
      if (eventId === routedEventId && search.get('threadId') === threadRootId) {
        navigateRoomThread(roomId, threadRootId, eventId, {
          replace: true,
          preserveRoomOrigin: true,
        });
      } else navigateRoomThread(roomId, threadRootId, eventId, { preserveRoomOrigin: true });
      return;
    }
    const open = () => navigateRoomFocusEvent(roomId, eventId);
    if (eventId !== routedEventId) open();
    else {
      // The room timeline acts on a change to the permalink, not another click on the same one.
      navigateRoom(roomId, undefined, { replace: true });
      requestAnimationFrame(open);
    }
  };
}
