import { useCallback } from 'react';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { revealHomeRoomOptions } from '../routes/roomNavigateState';
import {
  loadSearchHitOriginal,
  resolveSearchOriginalThread,
  type SearchHitOriginal,
  type SearchHitAuthorization,
  type SearchResultOpenTarget,
} from './searchResultOpenTarget';

/** Opens a search hit at its message: in its thread when it has one, else in its room. */
export const useOpenSearchResult = () => {
  const client = useMatrixClient();
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();

  return useCallback(
    async (
      roomId: string,
      target: SearchResultOpenTarget,
      options?: {
        knownTarget?: boolean;
        authorize?: SearchHitAuthorization;
        readOriginal?: (roomId: string, id: string) => Promise<SearchHitOriginal | null>;
      }
    ) => {
      if (options?.authorize && !options.authorize()) return false;
      const { mainEventId: id } = target;
      const needsLookup = !options?.knownTarget && !target.threadRootId;
      const original = needsLookup
        ? ((await (
            options?.readOriginal?.(roomId, id) ?? loadSearchHitOriginal(client, roomId, id)
          ).catch(() => undefined)) ?? undefined)
        : undefined;
      if (original === false || (needsLookup && options?.authorize && !options.authorize(original)))
        return false;
      const resolved = needsLookup
        ? (resolveSearchOriginalThread(client.getRoom(roomId), id, original) ?? target)
        : target;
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
