import { atom, type createStore } from 'jotai';

export const imageViewerOpenAtom = atom(false);

/** The open viewer closes without going Back when a cover notice opens a new destination. */
export const imageViewerNavigationCloseAtom = atom<(() => void) | undefined>(undefined);

export const closeImageViewerForNavigation = (store: ReturnType<typeof createStore>): void => {
  store.get(imageViewerNavigationCloseAtom)?.();
  store.set(imageViewerOpenAtom, false);
};
