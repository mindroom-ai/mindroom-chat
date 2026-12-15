import { useEffectEvent, useLayoutEffect } from 'react';
import {
  NotificationCountType,
  RoomEvent,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';

type Highlights = Map<Room, Map<string, boolean>>;
const highlightCount = (room: Room, id: string) =>
  room.getThreadUnreadNotificationCount(id, NotificationCountType.Highlight);

/** Record the SDK evidence already read by the section projection. */
export const collectSectionHighlights = () => {
  const highlights: Highlights = new Map();
  return {
    highlights,
    read(room: Room, id: string) {
      const count = highlightCount(room, id);
      let threads = highlights.get(room);
      if (!threads) highlights.set(room, (threads = new Map()));
      threads.set(id, count > 0);
      return count;
    },
  };
};

/** Sync can repeat both counts. Only a change to the presence of an observed highlight matters. */
export function useSectionHighlightUpdates(
  roomById: ReadonlyMap<string, Room>,
  allowedRoomIds: ReadonlySet<string>,
  highlights: Highlights | undefined,
  refresh: () => void
) {
  const enabled = highlights !== undefined;
  const onUnread = useEffectEvent(
    (
      room: Room,
      ...[counts, id]: Parameters<RoomEventHandlerMap[RoomEvent.UnreadNotifications]>
    ) => {
      const threads = highlights?.get(room);
      if (!threads) return;
      if (id) {
        const before = threads.get(id);
        const after = (counts?.highlight ?? 0) > 0;
        if (before !== undefined && before !== after) refresh();
      } else if (!counts) {
        // The SDK's sync reset can only clear highlights and does not name the threads.
        for (const [id, highlighted] of threads) {
          if (highlighted && highlightCount(room, id) <= 0) {
            refresh();
            break;
          }
        }
      }
    }
  );
  useLayoutEffect(() => {
    if (!enabled) return undefined;
    const stops = [...allowedRoomIds].flatMap((id) => {
      const room = roomById.get(id);
      if (!room) return [];
      const listen: RoomEventHandlerMap[RoomEvent.UnreadNotifications] = (...args) =>
        onUnread(room, ...args);
      room.on(RoomEvent.UnreadNotifications, listen);
      return [() => room.removeListener(RoomEvent.UnreadNotifications, listen)];
    });
    return () => stops.forEach((stop) => stop());
  }, [allowedRoomIds, enabled, roomById]);
}
