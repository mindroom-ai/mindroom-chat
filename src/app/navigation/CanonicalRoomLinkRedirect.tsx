import { Navigate, useLocation } from 'react-router-dom';
import { getDirectRoomPath, getHomeRoomPath, getSpacePath } from '../routes/pathUtils';

export function canonicalRoomLinkPath(
  roomId: string,
  eventId: string | undefined,
  isSpace: boolean,
  direct: boolean
) {
  const roomPath = direct ? getDirectRoomPath : getHomeRoomPath;
  return isSpace ? getSpacePath(roomId) : roomPath(roomId, eventId);
}

/** Replaces the pathname without changing its query, fragment or history state. */
export function CanonicalRoomLinkRedirect({ pathname }: { pathname: string }) {
  const { search, hash, state } = useLocation();
  return <Navigate to={{ pathname, search, hash }} state={state} replace />;
}
