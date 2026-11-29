/**
 * Collapsed sidebar categories, per user: pending edits override account choices and defaults.
 */
import { atom, type WritableAtom } from 'jotai';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../../lib/state/atomWithLocalStorage';
import {
  legacyClosedNavCategoriesStorageKey,
  legacyInitializedNavCategoriesStorageKey,
} from '../../preferences/accountStorageKeys';
import {
  clearLegacySidebarFoldsLocalStorage,
  clearSidebarFoldsLocalStorage,
  normalizeSidebarFoldId,
  pendingSidebarFoldsAtom,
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

const readStringArray = (key: string): string[] => {
  const value = getLocalStorageItem<unknown>(key, []);
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value.filter((item): item is string => typeof item === 'string')));
};

const initializeCategories = (closedKey: string, initializedKey: string, categoryIds: string[]) => {
  const initialized = readStringArray(initializedKey);
  const pending = categoryIds.filter((categoryId) => !initialized.includes(categoryId));
  if (pending.length === 0) return;

  const closed = readStringArray(closedKey);
  setLocalStorageItem(closedKey, Array.from(new Set([...closed, ...pending])));
  setLocalStorageItem(initializedKey, [...initialized, ...pending]);
};

const makeLegacyClosedNavCategoriesAtom = (
  userId: string,
  initiallyClosedCategoryIds: readonly string[]
): ClosedNavCategoriesAtom => {
  const closedKey = legacyClosedNavCategoriesStorageKey(userId);
  const initializedKey = legacyInitializedNavCategoriesStorageKey(userId);
  initializeCategories(
    closedKey,
    initializedKey,
    Array.from(new Set(initiallyClosedCategoryIds))
  );

  // Mirrors initializedKey in memory so storage-refused contexts still respect manual toggles.
  const initializedMemory = new Set<string>(readStringArray(initializedKey));
  const syncInitialized = (): Set<string> => {
    readStringArray(initializedKey).forEach((id) => initializedMemory.add(id));
    return initializedMemory;
  };

  const closedAtom = atomWithLocalStorage<Set<string>>(
    closedKey,
    // Preserve the fold of the section formerly named Snoozed. Next write uses Later.
    (key) => new Set(readStringArray(key).map(normalizeSidebarFoldId)),
    (key, categories) => setLocalStorageItem(key, Array.from(categories))
  );

  return atom<Set<string>, [ClosedNavCategoriesAction], void>(
    (get) => get(closedAtom),
    (get, set, action) => {
      if (action.type === 'INIT_CLOSED') {
        if (action.categoryIds.length === 0) return;
        const initialized = syncInitialized();
        const pending = Array.from(new Set(action.categoryIds)).filter(
          (categoryId) => !initialized.has(categoryId)
        );
        if (pending.length === 0) return;

        pending.forEach((categoryId) => initialized.add(categoryId));
        setLocalStorageItem(initializedKey, Array.from(initialized));

        const current = get(closedAtom);
        const next = new Set([...current, ...pending]);
        if (next.size !== current.size) set(closedAtom, next);
        return;
      }

      const { type, categoryId } = action;
      const initialized = syncInitialized();
      if (!initialized.has(categoryId)) {
        initialized.add(categoryId);
        setLocalStorageItem(initializedKey, Array.from(initialized));
      }

      const current = get(closedAtom);
      if ((type === 'PUT') === current.has(categoryId)) return;
      const next = new Set(current);
      if (type === 'PUT') next.add(categoryId);
      else next.delete(categoryId);
      set(closedAtom, next);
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
      const folds = { ...account.folds, ...(pending?.userId === userId ? pending.folds : {}) };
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
