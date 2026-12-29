import { useMemo } from 'react';
import {
  queryOptions,
  useQueries,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import type { MatrixClient } from 'matrix-js-sdk';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useActiveSession } from '../matrix/session/useSessionStore';
import {
  loadSearchHitOriginal,
  searchThreadKey,
  type SearchHitOriginal,
} from './searchResultOpenTarget';

const originalQuery = (
  client: MatrixClient,
  sessionId: string | undefined,
  roomId: string,
  id: string
) =>
  queryOptions({
    queryKey: ['search-edit-thread', sessionId, client.getUserId(), roomId, id],
    staleTime: Infinity,
    retry: false,
    queryFn: async () => (await loadSearchHitOriginal(client, roomId, id, sessionId)) ?? null,
  });

const collectOriginals = (results: UseQueryResult<SearchHitOriginal | null>[]) =>
  results.map(({ data }) => data);

/** The page only observes; the palette can ask for placement before painting. */
export const useSearchOriginalQueries = (
  refs: readonly (readonly [string, string])[],
  eager: boolean
) => {
  const client = useMatrixClient();
  const sessionId = useActiveSession()?.sessionId;
  const queryClient = useQueryClient();
  const data = useQueries({
    queries: refs.map(([roomId, id]) => ({
      ...originalQuery(client, sessionId, roomId, id),
      enabled: eager && typeof client.fetchRoomEvent === 'function',
    })),
    combine: collectOriginals,
  });
  const originals = useMemo(() => {
    const byId = new Map<string, SearchHitOriginal>();
    refs.forEach(([roomId, id], index) => {
      const original = data[index];
      if (original != null) byId.set(searchThreadKey(roomId, id), original);
    });
    return byId;
  }, [refs, data]);
  return {
    originals,
    readOriginal: (roomId: string, id: string) =>
      queryClient.fetchQuery(originalQuery(client, sessionId, roomId, id)),
  };
};
