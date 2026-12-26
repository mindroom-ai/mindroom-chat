import { atom } from 'jotai';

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
