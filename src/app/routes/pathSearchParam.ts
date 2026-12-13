// Typed readers for the search parameters that app routes understand.
import { getSpaceThreadsPath, type ActivitySearchTab } from './pathUtils';

type RoomSearchParams = {
  /** Servers to join an unknown room through. */
  viaServers?: string[];
  /** Root event of the thread to open in the room view. */
  threadId?: string;
};

type DirectCreateSearchParams = {
  userId?: string;
};

const readParam = (searchParams: URLSearchParams, name: string): string | undefined =>
  searchParams.get(name) ?? undefined;

/** Servers to join through, from `?via=` (permalinks) or `?viaServers=` (app routes). */
const readViaServers = (searchParams: URLSearchParams): string[] | undefined => {
  const via = [
    ...searchParams.getAll('via'),
    ...(searchParams.get('viaServers')?.split(',') ?? []),
  ].filter(Boolean);
  return via.length > 0 ? via : undefined;
};

export const getRoomSearchParams = (searchParams: URLSearchParams): RoomSearchParams => ({
  viaServers: readViaServers(searchParams),
  threadId: readParam(searchParams, 'threadId'),
});

export const getDirectCreateSearchParams = (
  searchParams: URLSearchParams
): DirectCreateSearchParams => ({
  userId: readParam(searchParams, 'userId'),
});

export const getActivitySearchParams = (
  searchParams: URLSearchParams
): { tab?: ActivitySearchTab } => {
  const tab = searchParams.get('tab');
  return { tab: tab === 'saved' || tab === 'reminders' ? tab : undefined };
};

/** A transient projection on the space's All threads page, not a saved filter. */
export const getSpaceThreadsSearchParams = (searchParams: URLSearchParams) => ({
  needsYouOutside: readParam(searchParams, 'needsYouOutside') === '1',
});

export const getOutsideNeedsYouPath = (spaceIdOrAlias: string): string =>
  `${getSpaceThreadsPath(spaceIdOrAlias)}?needsYouOutside=1`;
