import { ReactNode, useMemo } from 'react';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { ClosedNavCategoriesProvider } from '../ui/nav/useClosedNavCategories';
import { NavToActivePathProvider } from '../routes/useNavToActivePath';
import { makeClosedNavCategoriesAtom } from '../ui/nav/closedNavCategories';
import { makeNavToActivePathAtom } from '../routes/navToActivePath';
import { RECENTLY_OPENED_NAV_CATEGORY_ID } from '../sidebar/threads/recentlyOpenedCategory';
export const STATIC_SIDEBAR_FOLD_DEFAULTS = [RECENTLY_OPENED_NAV_CATEGORY_ID] as const;

/** The account's fold state and last page of each section. Live threads starts open. */
export function ClientInitStorageAtom({ children }: { children: ReactNode }) {
  const userId = useMatrixClient().getSafeUserId();
  const stored = useMemo(
    () => ({
      closedCategories: makeClosedNavCategoriesAtom(userId, STATIC_SIDEBAR_FOLD_DEFAULTS),
      lastPaths: makeNavToActivePathAtom(userId),
    }),
    [userId]
  );

  return (
    <ClosedNavCategoriesProvider value={stored.closedCategories}>
      <NavToActivePathProvider value={stored.lastPaths}>{children}</NavToActivePathProvider>
    </ClosedNavCategoriesProvider>
  );
}
