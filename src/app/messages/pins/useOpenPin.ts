import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useRoomRouteParams } from '../../navigation/useRoomRouteParams';

/** Jump to a room message in the room and a thread reply in its thread, even on a repeat jump. */
export function useOpenPin(roomId: string) {
  const { navigateRoom, navigateRoomFocusEvent, navigateRoomThread } = useRoomNavigate();
  const { eventId: routedEventId } = useRoomRouteParams();
  return (eventId: string, threadRootId?: string) => {
    const open = () => {
      if (threadRootId && threadRootId !== eventId)
        navigateRoomThread(roomId, threadRootId, eventId);
      else navigateRoomFocusEvent(roomId, eventId);
    };
    if (eventId !== routedEventId) open();
    else {
      // The timeline acts on a change to the permalink, not another click on the same one.
      navigateRoom(roomId, undefined, { replace: true });
      requestAnimationFrame(open);
    }
  };
}
