import { useCallback } from 'react';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { revealHomeRoomOptions } from '../routes/roomNavigateState';
import { fetchSearchHitThread, type SearchResultOpenTarget } from './searchResultOpenTarget';

/** Opens a search hit at its message: in its thread when it has one, else in its room. */
export const useOpenSearchResult = () => {
  const client = useMatrixClient();
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();

  return useCallback(
    async (
      roomId: string,
      target: SearchResultOpenTarget,
      options?: { knownTarget?: boolean; authorize?: () => boolean }
    ) => {
      if (options?.authorize && !options.authorize()) return false;
      const { mainEventId: id } = target;
      const resolved =
        options?.knownTarget || target.threadRootId
          ? target
          : await fetchSearchHitThread(client, roomId, id).catch(() => null);
      if (options?.authorize && !options.authorize()) return false;
      if (resolved?.threadRootId) {
        navigateRoomThread(
          roomId,
          resolved.threadRootId,
          resolved.threadTitle ? undefined : id,
          revealHomeRoomOptions
        );
      } else navigateRoom(roomId, id, revealHomeRoomOptions);
      return true;
    },
    [client, navigateRoom, navigateRoomThread]
  );
};
