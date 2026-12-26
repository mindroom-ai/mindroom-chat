import { atom, type createStore } from 'jotai';
import type { ResolvedDestination } from '../destinations/destinationRegistry';
import { roomTriggersDialogAtom } from './roomTriggersDialog';

export const roomSchedulesDialogAtom = atom<
  { roomId: string; opener?: HTMLButtonElement } | undefined
>(undefined);

export const roomDestinationDialogAtom = atom<
  | {
      roomId: string;
      id:
        | 'room/dialog/invite'
        | 'room/dialog/jump-to-time'
        | 'room/dialog/new-sub-room'
        | 'room/dialog/pins';
      opener?: HTMLButtonElement;
    }
  | undefined
>(undefined);

/** The room owns these existing renderers; following a link only opens them. */
export function openRoomDestinationDialog(
  store: ReturnType<typeof createStore>,
  roomId: string,
  { id, params }: ResolvedDestination,
  opener?: HTMLButtonElement
): boolean {
  switch (id) {
    case 'room/dialog/triggers':
      store.set(roomTriggersDialogAtom, { roomId, triggerId: params.triggerId, opener });
      return true;
    case 'room/dialog/schedules':
      store.set(roomSchedulesDialogAtom, { roomId, opener });
      return true;
    case 'room/dialog/invite':
    case 'room/dialog/jump-to-time':
    case 'room/dialog/new-sub-room':
    case 'room/dialog/pins':
      store.set(roomDestinationDialogAtom, { roomId, id, opener });
      return true;
    default:
      return false;
  }
}
