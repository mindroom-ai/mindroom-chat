import { atom, type WritableAtom } from 'jotai';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../lib/state/atomWithLocalStorage';
import { createUserScopedAtomRegistry } from '../lib/state/userScopedAtomRegistry';

export type CompactLaterSort = 'lastReply' | 'nextUp';

type LaterSortAtom = WritableAtom<CompactLaterSort, [CompactLaterSort], void>;
const storeKey = (userId: string) => `compactLaterSort:${userId}`;
const readSort = (key: string): CompactLaterSort =>
  getLocalStorageItem<unknown>(key, null) === 'nextUp' ? 'nextUp' : 'lastReply';

const registry = createUserScopedAtomRegistry<LaterSortAtom>({
  create: (userId) =>
    userId
      ? atomWithLocalStorage(storeKey(userId), readSort, setLocalStorageItem)
      : atom<CompactLaterSort>('lastReply'),
  getStorageKey: storeKey,
  cacheEmptyUserId: false,
});

export const getCompactLaterSortAtom = registry.getOrCreate;
export const clearCompactLaterSortStore = registry.clear;
