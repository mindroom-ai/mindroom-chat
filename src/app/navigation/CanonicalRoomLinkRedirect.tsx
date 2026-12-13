import { useAtomValue } from 'jotai';
import { Navigate, useLocation } from 'react-router-dom';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { getDirectRoomPath, getHomeRoomPath, getSpacePath } from '../routes/pathUtils';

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
  const roomPath = directs.has(roomId) ? getDirectRoomPath : getHomeRoomPath;
  const pathname = isSpace ? getSpacePath(roomId) : roomPath(roomId, eventId);
  return <Navigate to={{ pathname, search, hash }} state={state} replace />;
}
