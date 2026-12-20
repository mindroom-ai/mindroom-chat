import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedRoomEvent,
} from '../event-store/cache/eventRepository';
import { hydrateLoadedEvent } from '../event-store/cache/useRoomEvent';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { registerScopedKnownEvent } from '../matrix/scopedKnownEvent';

/** Resolve one saved message without putting it or its neighbours on an SDK timeline. */
export const openCachedRoomPermalink = async (
  mx: MatrixClient,
  room: Room,
  sessionId: string,
  eventId: string,
  isCurrentRoute: () => boolean,
  isRenderable: (event: MatrixEvent) => boolean,
  open: (target: ReturnType<typeof registerScopedKnownEvent>) => boolean
): Promise<boolean> => {
  const lease = captureCacheStoreWriteLease(sessionId, room.roomId);
  const isCurrent = () =>
    isCurrentRoute() && room.getMyMembership() === 'join' && isCacheStoreWriteLeaseCurrent(lease);
  const isVisible = (event: MatrixEvent) => {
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
      isRenderable(event)
    );
  };
  let release: (() => void) | undefined;
  try {
    if (!isCurrent()) return false;
    const raw = await loadCachedRoomEvent(sessionId, room.roomId, eventId);
    if (!raw || !isCurrent()) return false;
    const event = await hydrateLoadedEvent(mx, { room_id: room.roomId, ...raw });
    if (!isVisible(event)) return false;
    const target = registerScopedKnownEvent(room, event, { displayOnly: true });
    release = target.release;
    if (!isVisible(target.event) || !open(target)) return false;
    release = undefined;
    return true;
  } catch {
    return false;
  } finally {
    release?.();
  }
};
