import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedRoomEvent,
} from '../event-store/cache/eventRepository';
import { hydrateLoadedEvent } from '../event-store/cache/useRoomEvent';
import { isKnownRedactedEventId } from '../matrix/eventRevision';

/** Resolve exactly one saved message, without registering it or its neighbours with the SDK. */
export const openCachedRoomPermalink = async (
  mx: MatrixClient,
  room: Room,
  sessionId: string,
  eventId: string,
  isCurrentRoute: () => boolean,
  open: (event: MatrixEvent) => boolean
): Promise<boolean> => {
  const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
  const isCurrent = () =>
    isCurrentRoute() && room.getMyMembership() === 'join' && isCacheStoreWriteLeaseCurrent(lease);
  try {
    if (!isCurrent()) return false;
    const raw = await loadCachedRoomEvent(sessionId, room.roomId, eventId);
    if (!raw || !isCurrent()) return false;
    const event = await hydrateLoadedEvent(mx, { room_id: room.roomId, ...raw });
    const replacementId = event.replacingEvent()?.getId();
    return (
      isCurrent() &&
      event.getId() === eventId &&
      event.getRoomId() === room.roomId &&
      event.getType() === 'm.room.message' &&
      event.getStateKey() === undefined &&
      (!event.threadRootId || event.threadRootId === eventId) &&
      !event.isRedacted() &&
      !isKnownRedactedEventId(room, eventId) &&
      (!replacementId || !isKnownRedactedEventId(room, replacementId)) &&
      open(event)
    );
  } catch {
    return false;
  }
};
