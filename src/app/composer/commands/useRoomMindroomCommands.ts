import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getCommandCatalogController } from './commandCatalogController';

export const useRoomMindroomCommands = (room: Room) => {
  const controller = getCommandCatalogController(useMatrixClient());
  const seed = useMemo(() => controller.seed(room), [controller, room]);
  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(room, listener),
    [controller, room]
  );
  const snapshot = useCallback(() => controller.snapshot(room) ?? seed, [controller, room, seed]);
  return useSyncExternalStore(subscribe, snapshot);
};
