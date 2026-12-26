import { useOpenDestination } from './destinationContext';
import { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  type RoomSettingsPage,
  type RoomSettingsState,
  roomSettingsAtom,
} from './roomSettingsState';

export const useRoomSettingsState = (): RoomSettingsState | undefined =>
  useAtomValue(roomSettingsAtom);

/** Opens the settings dialog of a room or space, optionally on a given page. */
export const useOpenRoomSettings = () => {
  const open = useOpenDestination();
  return useCallback(
    (roomId: string, page?: RoomSettingsPage) => {
      open({
        destination: page ? `room/settings/${page}` : 'room/settings',
        source: { roomId },
        roomSettingsInPlace: true,
      });
    },
    [open]
  );
};

export const useCloseRoomSettings = () => {
  const setState = useSetAtom(roomSettingsAtom);
  return useCallback(() => setState(undefined), [setState]);
};
