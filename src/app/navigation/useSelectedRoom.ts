import { useRoomRouteParams } from './useRoomRouteParams';
import { useSelectedRoomId } from './roomAliasVisit';

/** The ID for the room segment, once this visit has an answer for any alias. */
export const useSelectedRoom = (): string | undefined =>
  useSelectedRoomId(useRoomRouteParams().roomIdOrAlias);
