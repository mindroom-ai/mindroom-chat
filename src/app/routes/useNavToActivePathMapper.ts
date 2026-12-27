import { useEffect } from 'react';
import { useSetAtom } from 'jotai';
import { matchPath, useLocation } from 'react-router-dom';
import { getSpaceThreadsSearchParams } from './pathSearchParam';
import { SPACE_THREADS_PATH } from './paths';
import { useNavToActivePathAtom } from './useNavToActivePath';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { isDestinationPresentationState } from './historyStack';

/** A section's own page (`/home/`, `/<space>/`), where a phone's drawer holds the room list out. */
const isSectionRoot = (pathname: string): boolean =>
  pathname.split('/').filter((segment) => segment.length > 0).length <= 1;

/**
 * Remembers the route a navigation section (`navId`) shows, so returning to the section reopens
 * it. With `preserveMobileContent`, opening the section's list on a phone keeps the remembered
 * room instead, so the next visit returns to that room rather than the bare list.
 */
export const useNavToActivePathMapper = (navId: string, preserveMobileContent = false): void => {
  const location = useLocation();
  // On a phone a section's root page is where its room list comes out.
  const onPhone = useScreenSizeContext() === ScreenSize.Mobile;
  const setNavToActivePath = useSetAtom(useNavToActivePathAtom());

  useEffect(() => {
    const { hash, pathname, search, state } = location;
    if (isDestinationPresentationState(state)) return;
    if (preserveMobileContent && onPhone && isSectionRoot(pathname)) {
      return;
    }
    // The outside-needs-you projection is not a destination to restore from the space rail.
    if (
      matchPath(SPACE_THREADS_PATH, pathname) &&
      getSpaceThreadsSearchParams(new URLSearchParams(search)).needsYouOutside
    ) {
      return;
    }
    setNavToActivePath({ type: 'PUT', navId, path: { pathname, search, hash } });
  }, [location, navId, onPhone, preserveMobileContent, setNavToActivePath]);
};
