import { useOpenDestination } from './destinationContext';
import { useCallback } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { type CreateSpaceModalState, createSpaceModalAtom } from './createSpaceModal';

export const useCreateSpaceModalState = (): CreateSpaceModalState | undefined =>
  useAtomValue(createSpaceModalAtom);

export const useOpenCreateSpaceModal = () => {
  const setState = useSetAtom(createSpaceModalAtom);
  const open = useOpenDestination();
  return useCallback(
    (spaceId?: string, options?: Omit<CreateSpaceModalState, 'spaceId'>) => {
      // This callback belongs to the explicit asking control, not a portable destination.
      if (options?.onCreated) setState({ spaceId, ...options });
      else
        open({
          destination: 'dialog/create-space',
          source: { roomId: spaceId },
          navigateOnCreate: options?.navigateOnCreate,
        });
    },
    [open, setState]
  );
};

export const useCloseCreateSpaceModal = () => {
  const setState = useSetAtom(createSpaceModalAtom);
  return useCallback(() => setState(undefined), [setState]);
};
