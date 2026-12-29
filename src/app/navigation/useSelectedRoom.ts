import { useRoomRouteParams } from './useRoomRouteParams';
import { useSelectedRoomId } from './useResolvedRoomIdOrAlias';

/**
 * The ID of the room the route opens (`:roomIdOrAlias`), with a verified alias resolved to its
 * room. Undefined on routes without a room or for an alias no joined room claims.
 */
export const useSelectedRoom = (): string | undefined =>
  useSelectedRoomId(useRoomRouteParams().roomIdOrAlias);
