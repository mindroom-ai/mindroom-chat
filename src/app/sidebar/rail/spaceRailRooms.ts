import { useRoomUnread } from '../../matrix/state/useUnread';
import { navigationRoomToUnreadAtom } from '../../notifications/navigationUnread';

/** Counts unread rooms the rail button represents, excluding archived rooms. */
export const useSpaceRailUnread = (spaceId: string) =>
  useRoomUnread(spaceId, navigationRoomToUnreadAtom);
