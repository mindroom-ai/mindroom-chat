import { useStore } from 'jotai';
import { openRoomDestinationDialog } from './roomDestinationDialogs';

/** A historical notice can show the unavailable trigger in its own room. */
export function useOpenRoomTriggers() {
  const store = useStore();
  return (roomId: string, opener?: HTMLButtonElement, triggerId?: string) => {
    openRoomDestinationDialog(
      store,
      roomId,
      { id: 'room/dialog/triggers', params: triggerId === undefined ? {} : { triggerId } },
      opener
    );
  };
}
