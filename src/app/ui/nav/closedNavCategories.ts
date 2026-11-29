/**
 * Collapsed sidebar categories, per user: pending edits override account choices and defaults.
 */
import { atom, type WritableAtom } from 'jotai';
import { atomWithLocalStorage, setLocalStorageItem } from '../../lib/state/atomWithLocalStorage';
import {
  legacyClosedNavCategoriesStorageKey,
  legacyInitializedNavCategoriesStorageKey,
} from '../../preferences/accountStorageKeys';
import {
  clearLegacySidebarFoldsLocalStorage,
  clearSidebarFoldsLocalStorage,
  normalizeSidebarFoldId,
  pendingSidebarFoldsAtom,
  readLegacySidebarFoldIds,
  sidebarFoldsAccountAtom,
  sidebarFoldsHomeDefaultsAtom,
} from '../../preferences/roamingSidebarFolds';

export type ClosedNavCategoriesAction =
  | { type: 'PUT'; categoryId: string }
  | { type: 'DELETE'; categoryId: string }
  | { type: 'INIT_CLOSED'; categoryIds: readonly string[] };

export type ClosedNavCategoriesAtom = WritableAtom<Set<string>, [ClosedNavCategoriesAction], void>;

/** A category ID from its parts, for example `makeNavCategoryId('home', 'rooms')`. */
export const makeNavCategoryId = (...parts: string[]): string => parts.join('|');

const makeLegacyClosedNavCategoriesAtom = (
  userId: string,
  defaults: readonly string[]
): ClosedNavCategoriesAtom => {
  const closedKey = legacyClosedNavCategoriesStorageKey(userId);
  const initializedKey = legacyInitializedNavCategoriesStorageKey(userId);
  const initialized = new Set<string>();
  const initialize = (ids: readonly string[]): string[] => {
    readLegacySidebarFoldIds(initializedKey).forEach((id) => initialized.add(id));
    const added: string[] = [];
    for (const id of ids) {
      if (initialized.has(id)) continue;
      initialized.add(id);
      added.push(id);
    }
    if (added.length) setLocalStorageItem(initializedKey, [...initialized]);
    return added;
  };
  const added = initialize(defaults);
  if (added.length) {
    setLocalStorageItem(closedKey, [...new Set([...readLegacySidebarFoldIds(closedKey), ...added])]);
  }
  const closed = atomWithLocalStorage<Set<string>>(
    closedKey,
    (key) => new Set(readLegacySidebarFoldIds(key).map(normalizeSidebarFoldId)),
    (key, ids) => setLocalStorageItem(key, [...ids])
  );
  return atom<Set<string>, [ClosedNavCategoriesAction], void>(
    (get) => get(closed),
    (get, set, action) => {
      const current = get(closed);
      if (action.type === 'INIT_CLOSED') {
        const next = new Set([...current, ...initialize(action.categoryIds)]);
        if (next.size !== current.size) set(closed, next);
      } else {
        const { categoryId } = action;
        initialize([categoryId]);
        const fold = action.type === 'PUT';
        if (fold === current.has(categoryId)) return;
        const next = new Set(current);
        if (fold) next.add(categoryId);
        else next.delete(categoryId);
        set(closed, next);
      }
    }
  );
};

export const makeClosedNavCategoriesAtom = (
  userId: string,
  initiallyClosedCategoryIds: readonly string[] = [],
  legacyFallback = true
): ClosedNavCategoriesAtom => {
  const defaults = new Set(initiallyClosedCategoryIds.map(normalizeSidebarFoldId));
  let legacy: ClosedNavCategoriesAtom | undefined;
  const fallback = () =>
    (legacy ??= makeLegacyClosedNavCategoriesAtom(userId, initiallyClosedCategoryIds));

  return atom<Set<string>, [ClosedNavCategoriesAction], void>(
    (get) => {
      const account = get(sidebarFoldsAccountAtom);
      if (!account && legacyFallback) return get(fallback());
      if (account?.userId !== userId) return defaults;

      const home = get(sidebarFoldsHomeDefaultsAtom);
      const pending = get(pendingSidebarFoldsAtom);
      const closed = new Set(defaults);
      if (home?.userId === userId) home.ids.forEach((id) => closed.add(id));
      const folds = {
        ...account.legacyFolds,
        ...account.folds,
        ...(pending?.userId === userId ? pending.folds : {}),
      };
      for (const [id, folded] of Object.entries(folds)) {
        if (folded) closed.add(id);
        else closed.delete(id);
      }
      return closed;
    },
    (get, set, action) => {
      const account = get(sidebarFoldsAccountAtom);
      if (!account && legacyFallback) return set(fallback(), action);
      if (account?.userId !== userId) return;
      if (action.type === 'INIT_CLOSED') {
        const home = get(sidebarFoldsHomeDefaultsAtom);
        const previous = home?.userId === userId ? home.ids : undefined;
        const ids = new Set([
          ...(previous ?? []),
          ...action.categoryIds.map(normalizeSidebarFoldId),
        ]);
        if (previous?.size !== ids.size) set(sidebarFoldsHomeDefaultsAtom, { userId, ids });
        return;
      }
      const pending = get(pendingSidebarFoldsAtom);
      if (pending?.userId !== userId) return;
      const id = normalizeSidebarFoldId(action.categoryId);
      const closed = action.type === 'PUT';
      if (pending.folds[id] !== closed) {
        set(pendingSidebarFoldsAtom, { ...pending, folds: { ...pending.folds, [id]: closed } });
      }
    }
  );
};

/** Forgets a user's collapsed categories, for when the account leaves this browser. */
export const clearClosedNavCategoriesStore = (
  userId: string,
  keepPendingKeys?: readonly string[]
): void => {
  clearLegacySidebarFoldsLocalStorage(userId);
  clearSidebarFoldsLocalStorage(userId, keepPendingKeys);
};
