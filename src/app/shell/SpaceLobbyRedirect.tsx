import { CanonicalRoomLinkRedirect } from '../navigation/CanonicalRoomLinkRedirect';
import { useSpace } from '../matrix/hooks/useSpace';
import { getSpaceLobbyPath } from '../routes/pathUtils';

/** Use the joined Space ID, not the original alias or escaped pathname. */
export function SpaceLobbyRedirect() {
  const { roomId } = useSpace();
  return <CanonicalRoomLinkRedirect pathname={getSpaceLobbyPath(roomId)} />;
}
