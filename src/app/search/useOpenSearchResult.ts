import { useCallback, useLayoutEffect, useRef } from 'react';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { revealHomeRoomOptions } from '../routes/roomNavigateState';
import {
  loadSearchHitOriginal,
  resolveSearchOriginalThread,
  type SearchHitOriginal,
  type SearchResultOpenTarget,
} from './searchResultOpenTarget';

type SelectTarget = (
  roomId: string,
  eventId: string,
  mainId: string,
  original?: SearchHitOriginal
) => SearchResultOpenTarget | undefined;

/** Read the committed projection, but do not follow it into a different search visit. */
export function useSearchSelection(scope: object, select: SelectTarget) {
  const current = useRef<{ scope: object; select: SelectTarget }>(undefined);
  useLayoutEffect(() => {
    current.current = { scope, select };
    return () => {
      current.current = undefined;
    };
  }, [scope, select]);
  return (...args: Parameters<SelectTarget>) =>
    current.current?.scope === scope ? current.current.select(...args) : undefined;
}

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
        authorize?: () => boolean;
        resolveTarget?: (original?: SearchHitOriginal) => SearchResultOpenTarget | undefined;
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
      if (original === false || (needsLookup && options?.authorize && !options.authorize()))
        return false;
      const resolved = options?.resolveTarget
        ? options.resolveTarget(original)
        : needsLookup
          ? { ...target, ...resolveSearchOriginalThread(client.getRoom(roomId), id, original) }
          : target;
      if (!resolved) return false;
      if (resolved.threadRootId) {
        navigateRoomThread(
          roomId,
          resolved.threadRootId,
          resolved.threadTitle ? undefined : resolved.mainEventId,
          revealHomeRoomOptions
        );
      } else navigateRoom(roomId, id, revealHomeRoomOptions);
      return true;
    },
    [client, navigateRoom, navigateRoomThread]
  );
};
