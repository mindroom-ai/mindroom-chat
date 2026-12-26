import { leavePage } from './inviteFragment';
import {
  AUTHENTICATION_RECOVERY_NAVIGATION_PARAM,
  NEW_VERSION_NAVIGATION_PARAM,
} from './serviceWorkerNavigation';

type NavigationMarker =
  typeof AUTHENTICATION_RECOVERY_NAVIGATION_PARAM | typeof NEW_VERSION_NAVIGATION_PARAM;

export const reloadWithNavigationMarker = (marker: NavigationMarker, reload = leavePage): void => {
  const url = new URL(window.location.href);
  url.searchParams.set(marker, '1');
  window.history.replaceState(window.history.state, '', url.href);
  reload();
};

/** The worker has seen the markers; keep them out of the router's initial location. */
export const clearNavigationMarkers = (): void => {
  const url = new URL(window.location.href);
  const markers = [AUTHENTICATION_RECOVERY_NAVIGATION_PARAM, NEW_VERSION_NAVIGATION_PARAM];
  if (!markers.some((marker) => url.searchParams.has(marker))) return;
  markers.forEach((marker) => url.searchParams.delete(marker));
  try {
    window.history.replaceState(window.history.state, '', url.href);
  } catch {
    // A browser that refuses history replacement leaves the marker in the address.
  }
};
