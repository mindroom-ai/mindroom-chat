import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { getPassiveModelController } from './modelController';

export const useRoomModels = (mx: MatrixClient, roomId: string | undefined) => {
  const controller = roomId ? getPassiveModelController(mx) : undefined;
  const subscribe = useCallback(
    (listener: () => void) =>
      (roomId && controller?.watchRoomModels(roomId, listener)) || (() => {}),
    [controller, roomId]
  );
  const getSnapshot = useCallback(
    () => (roomId && controller?.getRoomModelVersion(roomId)) || 0,
    [controller, roomId]
  );
  const version = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return useMemo(() => {
    void version;
    if (!roomId || !controller) return undefined;
    return {
      catalogs: controller.getRoomModels(roomId),
      threadOverrides: (threadId: string) => controller.getThreadModelOverrides(roomId, threadId),
    };
  }, [controller, roomId, version]);
};
