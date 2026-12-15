import { useLayoutEffect } from 'react';
import {
  NotificationCountType,
  RoomEvent,
  type Room,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';

/** Sections use the SDK's per-thread highlights even when the checkpoint rows are unchanged. */
export function useSectionHighlightVersion(
  enabled: boolean,
  entries: readonly CrossRoomThreadIndexEntry[],
  roomById: ReadonlyMap<string, Room>,
  allowedRoomIds: ReadonlySet<string>
) {
  const [version, refresh] = useForceUpdate();
  useLayoutEffect(() => {
    if (!enabled) return undefined;
    // Sync can emit both counts repeatedly. Only the presence of a highlight affects grouping.
    const hasHighlight = (room: Room, id: string) =>
      room.getThreadUnreadNotificationCount(id, NotificationCountType.Highlight) > 0;
    const byRoom = new Map<Room, Map<string, boolean>>();
    for (const { roomId, threadRootId } of entries) {
      if (!allowedRoomIds.has(roomId)) continue;
      const room = roomById.get(roomId);
      if (!room) continue;
      let threads = byRoom.get(room);
      if (!threads) byRoom.set(room, (threads = new Map()));
      threads.set(threadRootId, hasHighlight(room, threadRootId));
    }

    const stops = Array.from(byRoom, ([room, threads]) => {
      const check = (id: string) => {
        const before = threads.get(id);
        if (before === undefined) return false;
        const highlighted = hasHighlight(room, id);
        if (before === highlighted) return false;
        threads.set(id, highlighted);
        return true;
      };
      const onUnread: RoomEventHandlerMap[RoomEvent.UnreadNotifications] = (counts, threadId) => {
        if (threadId) {
          if (check(threadId)) refresh();
        } else if (!counts) {
          // A sync reset does not name the affected threads. Recheck only this room.
          let changed = false;
          for (const id of threads.keys()) if (check(id)) changed = true;
          if (changed) refresh();
        }
      };
      room.on(RoomEvent.UnreadNotifications, onUnread);
      return () => room.removeListener(RoomEvent.UnreadNotifications, onUnread);
    });
    return () => stops.forEach((stop) => stop());
  }, [allowedRoomIds, enabled, entries, refresh, roomById]);
  // On reveal, reread any counts that changed while the listeners were disconnected.
  return enabled ? version : undefined;
}
