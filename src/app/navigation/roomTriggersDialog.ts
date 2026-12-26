import { atom } from 'jotai';
import { useOpenDestination } from './destinationContext';

type RoomTriggersDialogState = {
  roomId: string;
  triggerId?: string;
  opener?: HTMLButtonElement;
};

export const roomTriggersDialogAtom = atom<RoomTriggersDialogState | undefined>(undefined);

export function useOpenRoomTriggers() {
  const open = useOpenDestination();
  return (roomId: string, opener?: HTMLButtonElement, triggerId?: string) =>
    open({
      destination: 'room/dialog/triggers',
      source: { roomId },
      params: triggerId !== undefined ? { triggerId } : undefined,
      opener,
    });
}
