import { atom } from 'jotai';
import { isRecord } from '../lib/isRecord';
import { isRoomId } from '../lib/matrixIds';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../lib/state/atomWithLocalStorage';
import { createUserScopedAtomRegistry } from '../lib/state/userScopedAtomRegistry';

export type SpaceOpeningPage = 'resume' | 'threads' | 'overview';
type ExplicitOpeningPage = Exclude<SpaceOpeningPage, 'resume'>;
type OpeningPages = ReadonlyMap<string, ExplicitOpeningPage>;

const storeKey = (sessionId: string) => `spaceOpeningPage:${sessionId}`;
const readPages = (key: string): OpeningPages => {
  const saved = getLocalStorageItem<unknown>(key, null);
  const pages = new Map<string, ExplicitOpeningPage>();
  if (isRecord(saved)) {
    for (const [id, page] of Object.entries(saved)) {
      if (isRoomId(id) && (page === 'threads' || page === 'overview')) pages.set(id, page);
    }
  }
  return pages;
};

const registry = createUserScopedAtomRegistry({
  create: (sessionId) => {
    const stored = atomWithLocalStorage(storeKey(sessionId), readPages, (key, pages) => {
      setLocalStorageItem(key, pages.size ? Object.fromEntries(pages) : undefined);
    });
    return atom(
      (get) => get(stored),
      (get, set, spaceId: string, page: SpaceOpeningPage) => {
        const current = get(stored);
        if ((current.get(spaceId) ?? 'resume') === page) return;
        const next = new Map(current);
        if (page === 'resume') next.delete(spaceId);
        else next.set(spaceId, page);
        set(stored, next);
      }
    );
  },
  getStorageKey: storeKey,
});

/** Explicit choices for this Matrix login on this device. Missing entries resume as usual. */
export const getSpaceOpeningPagesAtom = registry.getOrCreate;
export const clearSpaceOpeningPagesStore = registry.clear;
