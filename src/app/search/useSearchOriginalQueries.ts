import { useCallback } from 'react';
import {
  queryOptions,
  useQueries,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../matrix/session/useSessionStore';
import {
  loadSearchHitOriginal,
  searchThreadKey,
  type SearchHitOriginal,
  type SearchOriginals,
} from './searchResultOpenTarget';

/** The page only observes; the palette can ask for placement before painting. */
export const useSearchOriginalQueries = (refs: readonly [string, string][], eager: boolean) => {
  const client = useMatrixClient();
  const sessionId = useActiveSession()?.sessionId;
  const queryClient = useQueryClient();
  const original = (roomId: string, id: string) =>
    queryOptions({
      queryKey: ['search-edit-thread', sessionId, client.getUserId(), roomId, id],
      staleTime: Infinity,
      retry: false,
      queryFn: async () => (await loadSearchHitOriginal(client, roomId, id, sessionId)) ?? null,
    });
  const combine = useCallback(
    (results: UseQueryResult<SearchHitOriginal | null>[]): SearchOriginals =>
      Object.fromEntries(
        refs.map(([roomId, id], index) => [
          searchThreadKey(roomId, id),
          results[index]?.data ?? undefined,
        ])
      ),
    [refs]
  );
  return {
    originals: useQueries({
      queries: refs.map(([roomId, id]) => ({
        ...original(roomId, id),
        enabled: eager && typeof client.fetchRoomEvent === 'function',
      })),
      combine,
    }),
    readOriginal: (roomId: string, id: string) => queryClient.fetchQuery(original(roomId, id)),
  };
};
