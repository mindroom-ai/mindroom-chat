import { ReactNode, useMemo } from 'react';
import { useStore } from 'jotai';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import {
  STATIC_SIDEBAR_FOLD_DEFAULTS,
  sidebarFoldsAccountAtom,
} from '../preferences/roamingSidebarFolds';
import { ClosedNavCategoriesProvider } from '../ui/nav/useClosedNavCategories';
import { NavToActivePathProvider } from '../routes/useNavToActivePath';
import { makeClosedNavCategoriesAtom } from '../ui/nav/closedNavCategories';
import { makeNavToActivePathAtom } from '../routes/navToActivePath';

/**
 * The account's stored navigation state on this device: which sidebar categories are collapsed
 * (THREADS, its Quiet and Resolved sections and Recently Opened start collapsed until the person
 * opens them)
 * and the last page of each section.
 */
export function ClientInitStorageAtom({ children }: { children: ReactNode }) {
  const userId = useMatrixClient().getSafeUserId();
  const store = useStore();
  // A bound shell must not fall back to writing legacy keys during account teardown.
  const stored = useMemo(
    () => ({
      closedCategories: makeClosedNavCategoriesAtom(
        userId,
        STATIC_SIDEBAR_FOLD_DEFAULTS,
        !store.get(sidebarFoldsAccountAtom)
      ),
      lastPaths: makeNavToActivePathAtom(userId),
    }),
    [userId, store]
  );

  return (
    <ClosedNavCategoriesProvider value={stored.closedCategories}>
      <NavToActivePathProvider value={stored.lastPaths}>{children}</NavToActivePathProvider>
    </ClosedNavCategoriesProvider>
  );
}
