import { atom, type createStore } from 'jotai';

export const imageViewerOpenAtom = atom(false);

/** The open viewer runs a cover notice's jump after consuming its viewer-only history entry. */
export const imageViewerNavigationCloseAtom = atom<((navigate: () => void) => void) | undefined>(
  undefined
);

export const navigateAfterClosingImageViewer = (
  store: ReturnType<typeof createStore>,
  navigate: () => void
): void => {
  const close = store.get(imageViewerNavigationCloseAtom);
  if (close) close(navigate);
  else navigate();
};
