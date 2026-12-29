import { Navigate, useLocation } from 'react-router-dom';
import { useSpace } from '../matrix/hooks/useSpace';
import { getSpaceLobbyPath } from '../routes/pathUtils';

/** Use the joined Space ID, not the original alias or escaped pathname. */
export function SpaceLobbyRedirect() {
  const { search, hash, state } = useLocation();
  const { roomId } = useSpace();
  return (
    <Navigate to={{ pathname: getSpaceLobbyPath(roomId), search, hash }} state={state} replace />
  );
}
