import { atom, type createStore } from 'jotai';
import type { ResolvedDestination } from '../destinations/destinationRegistry';

export const roomTriggersDialogAtom = atom<
  { roomId: string; triggerId?: string; opener?: HTMLButtonElement } | undefined
>(undefined);

export const roomSchedulesDialogAtom = atom<
  | { roomId: string; threadId?: string; openThreadId?: string; opener?: HTMLButtonElement }
  | undefined
>(undefined);

export const roomDestinationDialogAtom = atom<
  { roomId: string; opener?: HTMLButtonElement } | undefined
>(undefined);

/** Header overlays keep their own presentation; a destination only asks to show one. */
export function openRoomDestinationDialog(
  store: ReturnType<typeof createStore>,
  roomId: string,
  { id, params }: Pick<ResolvedDestination, 'id' | 'params'>,
  opener?: HTMLButtonElement,
  threadId?: string,
  openThreadId?: string
): boolean {
  switch (id) {
    case 'room/dialog/triggers':
      store.set(roomTriggersDialogAtom, { roomId, triggerId: params.triggerId, opener });
      return true;
    case 'room/dialog/schedules':
      store.set(roomSchedulesDialogAtom, { roomId, threadId, openThreadId, opener });
      return true;
    case 'room/dialog/pins':
      store.set(roomDestinationDialogAtom, { roomId, opener });
      return true;
    default:
      return false;
  }
}
