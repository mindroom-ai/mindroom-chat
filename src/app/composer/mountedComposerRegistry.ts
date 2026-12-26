import type { createStore } from 'jotai';

type Store = ReturnType<typeof createStore>;

/** Routes detached work to the most recently mounted view of the same draft. */
export const createMountedComposerRegistry = <Owner>() => {
  const stores = new WeakMap<Store, Map<string, Set<Owner>>>();
  return {
    register(store: Store, key: string, owner: Owner): () => void {
      const drafts = stores.get(store) ?? new Map<string, Set<Owner>>();
      stores.set(store, drafts);
      const owners = drafts.get(key) ?? new Set<Owner>();
      drafts.set(key, owners);
      owners.add(owner);
      return () => {
        owners.delete(owner);
        if (owners.size === 0) drafts.delete(key);
      };
    },
    get(store: Store, key: string, matches: (owner: Owner) => boolean = () => true) {
      const owners = stores.get(store)?.get(key);
      return owners && [...owners].findLast(matches);
    },
  };
};
