import { useAtomValue } from 'jotai';
import { Navigate, useLocation } from 'react-router-dom';
import { mDirectAtom } from '../matrix/state/mDirectList';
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

/** Canonicalizes a /room link without changing its query, fragment or history state. */
export function CanonicalRoomLinkRedirect({
  roomId,
  eventId,
  isSpace,
}: {
  roomId: string;
  eventId?: string;
  isSpace: boolean;
}) {
  const { search, hash, state } = useLocation();
  const directs = useAtomValue(mDirectAtom);
  const pathname = canonicalRoomLinkPath(roomId, eventId, isSpace, directs.has(roomId));
  return <Navigate to={{ pathname, search, hash }} state={state} replace />;
}
