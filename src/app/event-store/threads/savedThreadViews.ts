import { atom, useAtomValue, useStore } from 'jotai';
import { useMemo } from 'react';
import { isRecord } from '../../lib/isRecord';
import { randomUuid } from '../../lib/randomUuid';
import { getLocalStorageItem } from '../../lib/state/atomWithLocalStorage';
import { AccountDataEvent } from '../../matrix/types/accountData';
import { savedThreadViewsStorageKey } from '../../preferences/accountStorageKeys';
import { listedThreadFilterState } from '../timeline/roomTimelineViewState';
import {
  createDefaultThreadFilterState,
  deserializeThreadFilterState,
  hasChosenThreadFilters,
  projectThreadFilterState,
  serializeThreadFilterState,
  type SerializedThreadFilterState,
  type ThreadFilterState,
} from './roomThreadOverviewModel';
import { hasCrossRoomThreadFilters } from './threadCrossRoomFilters';
import { hasThreadScopeRules } from './threadFilterScope';

export const SAVED_THREAD_VIEWS_EVENT_TYPE = AccountDataEvent.MindroomClientSavedThreadViews;
export const SAVED_THREAD_VIEWS_VERSION = 1;
export const MAX_SAVED_THREAD_VIEWS = 30;
export const MAX_SAVED_THREAD_VIEW_NAME_LENGTH = 80;

export type StoredSavedThreadView = {
  name: string;
  state: SerializedThreadFilterState;
  created_at: number;
  updated_at: number;
};
export type SavedThreadViewsMap = Record<string, StoredSavedThreadView>;
export type SavedThreadViewsContent = { version: 1; views: SavedThreadViewsMap };
export type SavedThreadView = {
  id: string;
  name: string;
  state: ThreadFilterState;
  createdAt: number;
  updatedAt: number;
};
type Edit = StoredSavedThreadView | null;
export type SavedThreadViewEdits = Record<string, Edit>;
type Store = ReturnType<typeof useStore>;
type Account = { userId: string; views: SavedThreadViewsMap; legacyViews: SavedThreadViewsMap };
type Pending = { userId: string; deviceId: string; edits: SavedThreadViewEdits };
export const savedThreadViewsAccountAtom = atom<Account | null>(null);
export const pendingSavedThreadViewsAtom = atom<Pending | undefined>(undefined);

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const validId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && !/\s/.test(id);
const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;
const validName = (name: string): boolean =>
  name.length > 0 && name.length <= MAX_SAVED_THREAD_VIEW_NAME_LENGTH;
const snapshotState = (state: unknown): SerializedThreadFilterState =>
  serializeThreadFilterState(deserializeThreadFilterState(state));

const readEntry = (value: unknown): StoredSavedThreadView | undefined => {
  if (!isRecord(value)) return undefined;
  const { state, created_at, updated_at } = value;
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (
    !validName(name) ||
    !isRecord(state) ||
    (state.v !== 1 && state.v !== 2) ||
    !isTimestamp(created_at) ||
    !isTimestamp(updated_at)
  )
    return undefined;
  return { name, state: snapshotState(state), created_at, updated_at };
};

export const readSavedThreadViewEdits = (views: unknown): SavedThreadViewEdits =>
  isRecord(views)
    ? Object.fromEntries(
        Object.entries(views).flatMap(([id, value]) => {
          const edit = value === null ? null : readEntry(value);
          return validId(id) && edit !== undefined ? [[id, edit] as const] : [];
        })
      )
    : {};

const applyEdits = (base: SavedThreadViewsMap, edits: SavedThreadViewEdits) => {
  const entries = new Map(Object.entries(base));
  for (const [id, edit] of Object.entries(edits)) {
    if (edit) entries.set(id, edit);
    else entries.delete(id);
  }
  return Object.fromEntries(
    [...entries]
      .sort(
        ([aId, a], [bId, b]) =>
          b.updated_at - a.updated_at || b.created_at - a.created_at || compare(aId, bId)
      )
      .slice(0, MAX_SAVED_THREAD_VIEWS)
  );
};
const storedEdits = (content: unknown): SavedThreadViewEdits =>
  isRecord(content) && content.version === SAVED_THREAD_VIEWS_VERSION
    ? readSavedThreadViewEdits(content.views)
    : {};
export const readSavedThreadViews = (content: unknown): SavedThreadViewsMap =>
  applyEdits({}, storedEdits(content));

export const mergeSavedThreadViews = (
  content: unknown,
  edits: SavedThreadViewEdits
): (SavedThreadViewsContent & Record<string, unknown>) | undefined => {
  const stored = isRecord(content) ? content : {};
  if (typeof stored.version === 'number' && stored.version > SAVED_THREAD_VIEWS_VERSION)
    return undefined;
  return {
    ...stored,
    version: SAVED_THREAD_VIEWS_VERSION,
    views: applyEdits({}, { ...storedEdits(stored), ...readSavedThreadViewEdits(edits) }),
  };
};

export const sameSavedThreadViewEdit = (a: Edit | undefined, b: Edit | undefined): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.name === b.name &&
    a.created_at === b.created_at &&
    a.updated_at === b.updated_at &&
    JSON.stringify(a.state) === JSON.stringify(b.state));

export const loadLegacySavedThreadViews = (userId: string): SavedThreadViewsMap => {
  const value = getLocalStorageItem<unknown>(savedThreadViewsStorageKey(userId), null);
  const entries = new Map<string, StoredSavedThreadView>();
  if (isRecord(value) && value.v === 1 && Array.isArray(value.views)) {
    for (const row of value.views as unknown[]) {
      if (!isRecord(row) || !validId(row.id) || entries.has(row.id)) continue;
      const stamp = entries.size + 1;
      const entry = readEntry({ ...row, created_at: stamp, updated_at: stamp });
      if (entry) entries.set(row.id, entry);
      if (entries.size >= MAX_SAVED_THREAD_VIEWS) break;
    }
  }
  return Object.fromEntries(entries);
};

const toView = (id: string, row: StoredSavedThreadView): SavedThreadView => ({
  id,
  name: row.name,
  state: deserializeThreadFilterState(row.state),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
export const effectiveSavedThreadViewsAtom = atom((get) => {
  const account = get(savedThreadViewsAccountAtom);
  const pending = get(pendingSavedThreadViewsAtom);
  if (!account) return [];
  return Object.entries(
    applyEdits(
      { ...account.legacyViews, ...account.views },
      pending?.userId === account.userId ? pending.edits : {}
    )
  )
    .sort(([aId, a], [bId, b]) => a.created_at - b.created_at || compare(aId, bId))
    .map(([id, row]) => toView(id, row));
});

// After a PUT starts, a reversal matching the old account state must still be sent.
const awaitingEcho = new WeakMap<Store, SavedThreadViewEdits>();
export const setSavedThreadViewsAwaitingEcho = (store: Store, edits?: SavedThreadViewEdits) => {
  if (edits && Object.keys(edits).length) awaitingEcho.set(store, edits);
  else awaitingEcho.delete(store);
};
const activeAccount = (store: Store) => {
  const account = store.get(savedThreadViewsAccountAtom);
  const pending = store.get(pendingSavedThreadViewsAtom);
  return account && pending?.userId === account.userId ? { account, pending } : undefined;
};
const editView = (
  store: Store,
  { account, pending }: NonNullable<ReturnType<typeof activeAccount>>,
  id: string,
  edit: Edit
): void => {
  const edits = { ...pending.edits, [id]: edit };
  const baseline = Object.hasOwn(account.views, id)
    ? account.views[id]
    : Object.hasOwn(account.legacyViews, id)
      ? account.legacyViews[id]
      : null;
  const inFlight = awaitingEcho.get(store);
  if (sameSavedThreadViewEdit(edit, baseline) && (!inFlight || !Object.hasOwn(inFlight, id)))
    delete edits[id];
  store.set(pendingSavedThreadViewsAtom, { ...pending, edits });
};

type NameError = 'empty' | 'tooLong' | 'duplicateName';
type Result<Reason> = { ok: true; view: SavedThreadView } | { ok: false; reason: Reason };
export type SaveSavedViewResult = Result<NameError | 'limit' | 'unavailable'>;
export type RenameSavedViewResult = Result<NameError | 'notFound' | 'unavailable'>;
const nameError = (
  name: string,
  views: readonly SavedThreadView[],
  id?: string
): NameError | undefined => {
  if (!name) return 'empty';
  if (!validName(name)) return 'tooLong';
  if (views.some((view) => view.id !== id && view.name.toLowerCase() === name.toLowerCase()))
    return 'duplicateName';
  return undefined;
};

export const saveSavedThreadView = (
  store: Store,
  name: string,
  state: ThreadFilterState
): SaveSavedViewResult => {
  const account = activeAccount(store);
  if (!account) return { ok: false, reason: 'unavailable' };
  const views = store.get(effectiveSavedThreadViewsAtom);
  const trimmed = name.trim();
  const reason = nameError(trimmed, views);
  if (reason) return { ok: false, reason };
  if (views.length >= MAX_SAVED_THREAD_VIEWS) return { ok: false, reason: 'limit' };
  const id = randomUuid();
  const stamp = Math.max(1, Date.now(), ...views.map((view) => view.createdAt + 1));
  const row = {
    name: trimmed,
    state: snapshotState(serializeThreadFilterState(state)),
    created_at: stamp,
    updated_at: stamp,
  };
  editView(store, account, id, row);
  return { ok: true, view: toView(id, row) };
};

export const renameSavedThreadView = (
  store: Store,
  id: string,
  name: string
): RenameSavedViewResult => {
  const account = activeAccount(store);
  if (!account) return { ok: false, reason: 'unavailable' };
  const views = store.get(effectiveSavedThreadViewsAtom);
  const view = views.find((item) => item.id === id);
  if (!view) return { ok: false, reason: 'notFound' };
  const trimmed = name.trim();
  if (view.name === trimmed) return { ok: true, view };
  const reason = nameError(trimmed, views, id);
  if (reason) return { ok: false, reason };
  const row = {
    name: trimmed,
    state: serializeThreadFilterState(view.state),
    created_at: view.createdAt,
    updated_at: Math.max(Date.now(), view.updatedAt + 1),
  };
  editView(store, account, id, row);
  return { ok: true, view: toView(id, row) };
};

export const deleteSavedThreadView = (store: Store, id: string): void => {
  const account = activeAccount(store);
  if (account && store.get(effectiveSavedThreadViewsAtom).some((view) => view.id === id))
    editView(store, account, id, null);
};

export const useSavedThreadViews = () => {
  const store = useStore();
  const views = useAtomValue(effectiveSavedThreadViewsAtom);
  return useMemo(
    () => ({
      views,
      saveView: (name: string, state: ThreadFilterState) => saveSavedThreadView(store, name, state),
      renameView: (id: string, name: string) => renameSavedThreadView(store, id, name),
      deleteView: (id: string) => deleteSavedThreadView(store, id),
    }),
    [store, views]
  );
};

export const hasCrossRoomSavedFilters = (state: ThreadFilterState): boolean =>
  hasThreadScopeRules(state.scope) || hasCrossRoomThreadFilters(state);

export const stripCrossRoomFilters = ({
  scope,
  waiting,
  dm,
  agent,
  inTerms,
  fromTerms,
  ...state
}: ThreadFilterState): ThreadFilterState => state;

export const isCrossRoomOnlySavedView = (
  view: SavedThreadView,
  roomDefaults: ThreadFilterState
): boolean => {
  if (!hasCrossRoomSavedFilters(view.state)) return false;
  const stripped = stripCrossRoomFilters(view.state);
  // All Threads does not hide done and snoozed by default as Compact / List does.
  return (
    !hasChosenThreadFilters(stripped, roomDefaults) ||
    !hasChosenThreadFilters(stripped, createDefaultThreadFilterState())
  );
};

type MatchContext = { grouped: boolean; hasMindroomAgents: boolean };
const projectForMatch = (state: ThreadFilterState, { grouped, hasMindroomAgents }: MatchContext) =>
  listedThreadFilterState(projectThreadFilterState(state, hasMindroomAgents), grouped);

export const canonicalFilterMatchKey = (
  state: ThreadFilterState,
  context: MatchContext
): string => {
  const { sortBy, sortDirection, forMe, time, tags, inTerms, fromTerms, ...filters } =
    serializeThreadFilterState(projectForMatch(state, context));
  const orderedTerms = (terms: typeof inTerms) => terms?.sort((a, b) => compare(a.value, b.value));
  return JSON.stringify({
    ...filters,
    forMe: Boolean(forMe),
    time: time && { kind: time.kind, days: time.days },
    tags: Object.fromEntries(Object.entries(tags).sort(([a], [b]) => compare(a, b))),
    inTerms: orderedTerms(inTerms),
    fromTerms: orderedTerms(fromTerms),
  });
};

export const findMatchingSavedView = (
  views: readonly SavedThreadView[],
  state: ThreadFilterState,
  defaults: ThreadFilterState,
  context: MatchContext
): SavedThreadView | undefined => {
  if (!hasChosenThreadFilters(projectForMatch(state, context), projectForMatch(defaults, context)))
    return undefined;
  const key = canonicalFilterMatchKey(state, context);
  return views.find((view) => canonicalFilterMatchKey(view.state, context) === key);
};
