import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';

export type ThreadFilterView = 'compact' | 'threads' | 'space';
export type UpdateThreadFilters = (update: (state: ThreadFilterState) => ThreadFilterState) => void;

export type RoomsFacet = {
  panel: React.ReactNode;
  labels: ReadonlyMap<string, string>;
  onRemove: (id: string) => void;
};

const UNREAD = {
  key: 'unread',
  label: 'threadFilter.unreadOnly',
  on: 'include',
  off: 'any',
} as const;
const COMPACT_LIST = [
  { key: 'resolved', label: 'threadFilter.includeDone', on: 'any', off: 'exclude' },
  { key: 'snoozed', label: 'threadFilter.includeSnoozed', on: 'any', off: 'exclude' },
  UNREAD,
] as const;

export const visibilityOptions = (view: ThreadFilterView, grouped: boolean) =>
  view === 'compact'
    ? grouped
      ? [UNREAD]
      : COMPACT_LIST
    : ([
        { key: 'resolved', label: 'threadFilter.hideDone', on: 'exclude', off: 'any' },
        UNREAD,
      ] as const);
