import {
  createDefaultRoomThreadFilterState,
  isIgnoredFilterActive,
  type ThreadFilterState,
  type TriState,
} from '../../event-store/threads/roomThreadOverviewModel';
import type {
  RenameSavedViewResult,
  SavedThreadView,
  SaveSavedViewResult,
} from '../../event-store/threads/savedThreadViews';
import type { ScopeRuleId } from '../../event-store/threads/threadFilterScope';

export type ThreadFilterView = 'compact' | 'threads' | 'space';
export type UpdateThreadFilters = (update: (state: ThreadFilterState) => ThreadFilterState) => void;

export const FILTER_FACET_LABELS = {
  rooms: 'spaceThreads.roomFilter.label',
  people: 'mindroomUi.threads.threadPeopleFilter.label',
  tags: 'mindroomUi.threads.threadTagFilter.label',
  visibility: 'threadFilter.visibility',
  saved: 'threadFilter.saved',
} as const;
export type FilterFacetId = keyof typeof FILTER_FACET_LABELS;

export interface SavedViewsFacet {
  views: readonly SavedThreadView[];
  matchedSavedView?: SavedThreadView | undefined;
  canSave: boolean;
  crossRoomDsl: boolean;
  hasMindroomAgents: boolean;
  grouped: boolean;
  onApplyView: (state: ThreadFilterState) => void;
  onSaveView: (name: string) => SaveSavedViewResult;
  onRenameView: (id: string, name: string) => RenameSavedViewResult;
  onDeleteView: (id: string) => void;
}

export type RoomsFacet = {
  panel: React.ReactNode;
  labels: ReadonlyMap<ScopeRuleId, string>;
};

const VISIBILITY_ROWS = [
  { key: 'resolved', label: 'threadFilter.status', values: ['exclude', 'include', 'any'] },
  { key: 'snoozed', label: 'threadFilter.schedule', values: ['exclude', 'include', 'any'] },
  { key: 'unread', label: 'threadFilter.read', values: ['any', 'include'] },
  { key: 'streaming', label: 'threadFilter.activity', values: ['any', 'include'] },
  { key: 'scheduled', label: 'thread.status.scheduled', values: ['any', 'include', 'exclude'] },
  { key: 'idle', label: 'thread.status.idle', values: ['any', 'include', 'exclude'] },
  { key: 'ignored', label: 'threadFilters.ignored', values: ['exclude', 'any', 'include'] },
] as const;

type VisibilityKey = (typeof VISIBILITY_ROWS)[number]['key'];

export const isLiftedVisibility = (key: string, value: TriState, grouped: boolean): boolean =>
  grouped && (key === 'resolved' || key === 'snoozed') && value !== 'include';

export const visibilityRows = (grouped: boolean, hasMindroomAgents: boolean) =>
  VISIBILITY_ROWS.filter(
    ({ key }) => hasMindroomAgents || (key !== 'streaming' && key !== 'scheduled' && key !== 'idle')
  ).map((row) =>
    isLiftedVisibility(row.key, 'any', grouped)
      ? { ...row, values: ['any', 'include'] as const }
      : row
  );

export function visibilityCount(
  state: ThreadFilterState,
  view: ThreadFilterView,
  grouped: boolean,
  hasMindroomAgents: boolean
): number {
  const defaults = createDefaultRoomThreadFilterState(view);
  return visibilityRows(grouped, hasMindroomAgents).filter(({ key }) =>
    key === 'ignored'
      ? isIgnoredFilterActive(state)
      : !isLiftedVisibility(key, state[key], grouped) && state[key] !== defaults[key]
  ).length;
}

const presenceLabels = {
  any: 'threadFilter.all',
  include: 'threadFilters.only',
  exclude: 'threadFilters.hide',
} as const;

export const visibilityLabels = {
  resolved: {
    exclude: 'threadFilter.open',
    include: 'thread.workflow.done',
    any: 'threadFilter.all',
  },
  snoozed: {
    exclude: 'threadFilter.active',
    include: 'thread.workflow.later',
    any: 'threadFilter.all',
  },
  unread: {
    exclude: 'threadFilter.readOnly',
    include: 'thread.status.unread',
    any: 'threadFilter.all',
  },
  streaming: {
    exclude: 'threadFilter.notStreaming',
    include: 'thread.status.streaming',
    any: 'threadFilter.all',
  },
  scheduled: presenceLabels,
  idle: presenceLabels,
  ignored: {
    exclude: 'threadFilters.hide',
    any: 'threadFilters.show',
    include: 'threadFilters.only',
  },
} as const satisfies Record<VisibilityKey, Record<TriState, string>>;

export function visibilityChipLabel(key: string, value: TriState) {
  if (key === 'resolved' && value === 'any') return 'threadFilter.includeDone';
  if (key === 'snoozed' && value === 'any') return 'threadFilter.includeSnoozed';
  if (key === 'unread' && value === 'include') return 'threadFilter.unreadOnly';
  // These chips use the status name, not their row's generic Only/Hide labels.
  if (key === 'scheduled' || key === 'idle') return undefined;
  return Object.hasOwn(visibilityLabels, key)
    ? visibilityLabels[key as VisibilityKey][value]
    : undefined;
}
