import { useOpenDestination } from './destinationContext';
import { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { type CreateRoomModalState, createRoomModalAtom } from './createRoomModal';

export const useCreateRoomModalState = (): CreateRoomModalState | undefined =>
  useAtomValue(createRoomModalAtom);

export const useOpenCreateRoomModal = () => {
  const open = useOpenDestination();
  return useCallback(
    (spaceId?: string) => open({ destination: 'dialog/create-room', source: { roomId: spaceId } }),
    [open]
  );
};

export const useCloseCreateRoomModal = () => {
  const setState = useSetAtom(createRoomModalAtom);
  return useCallback(() => setState(undefined), [setState]);
};
