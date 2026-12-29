import { useLocation } from 'react-router-dom';
import { isRoomId } from '../matrix/matrix';
import { useSelectedRoomId } from './useResolvedRoomIdOrAlias';
import { ROUTE_PARAM_SEGMENT, routeSegment } from './useRoomRouteParams';

/**
 * The ID of the space the route is inside (`/:spaceIdOrAlias/...`), with a known alias resolved.
 * Undefined on the Home, Direct and other fixed sections. The first segment is read as written
 * and decoded once, from the parse every row of a list shares: useMatch decodes it already, and
 * reads a literal `%2F` in an ID as `/`.
 */
export const useSelectedSpace = (): string | undefined => {
  const address = routeSegment(useLocation().pathname, ROUTE_PARAM_SEGMENT.spaceIdOrAlias);
  const roomId = useSelectedRoomId(address);
  return isRoomId(roomId) ? roomId : undefined;
};
