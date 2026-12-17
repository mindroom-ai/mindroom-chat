import { isInAppPath } from './afterLoginRedirectPath';
import { getHomePath, isConnectionsHandoff, isConnectionsPath } from './pathUtils';
import { CONNECTIONS_PATH } from './paths';

/**
 * The saved route, when its path (before `?` and `#`) stays inside the app; else Home. A
 * backslash in the search or the hash, as a search for `C:\work` has, is data.
 */
export const resolveSessionRestorePath = (lastKnownPath?: string): string => {
  const pathname = lastKnownPath?.split(/[?#]/, 1)[0];
  if (!lastKnownPath || !isInAppPath(pathname)) return getHomePath();
  if (!isConnectionsPath(pathname)) return lastKnownPath;
  const suffix = lastKnownPath.slice(pathname.length);
  const [search = ''] = suffix.split('#', 1);
  // Migrate saved views off the legacy alias, but never restore a portal sign-in intent.
  return isConnectionsHandoff(CONNECTIONS_PATH, search, false)
    ? getHomePath()
    : `${CONNECTIONS_PATH}${suffix}`;
};
