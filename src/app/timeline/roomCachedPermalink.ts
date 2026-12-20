import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { useLayoutEffect, type Dispatch, type SetStateAction } from 'react';
import { hydrateCachedEvents } from '../event-store/cache/eventCacheEditUtils';
import {
  type CacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  loadCachedRoomEvent,
} from '../event-store/cache/eventRepository';
import { hydrateLoadedEvent } from '../event-store/cache/useRoomEvent';
import type { SyncEngine } from '../event-store/engine';
import type { Timeline } from '../event-store/timeline/timelinePagination';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { registerScopedKnownEvent, watchScopedKnownEvent } from '../matrix/scopedKnownEvent';
import type { RoomTimelineFocusItem } from './roomFocusScrollController';

/** Recovery can revise a saved row without announcing a live event. */
export const useCachedRoomPermalinkRecovery = (
  room: Room,
  eventId: string | undefined,
  timeline: Timeline,
  subscribe: SyncEngine['subscribeRoomRecovery'],
  repaint: () => void,
  rebuild: () => Timeline,
  setTimeline: Dispatch<SetStateAction<Timeline>>,
  setFocus: Dispatch<SetStateAction<RoomTimelineFocusItem | undefined>>
) => {
  const saved =
    eventId && timeline.cachedPermalinkEventId === eventId
      ? timeline.linkedTimelines[0]?.getEvents()[0]
      : undefined;
  const shownEditId = saved?.replacingEvent()?.getId();
  useLayoutEffect(
    () =>
      saved &&
      watchScopedKnownEvent(room, saved, (id, placed) => {
        if (placed) return;
        setTimeline((current) =>
          current.linkedTimelines[0]?.getEvents()[0] === saved &&
          current.cachedPermalinkEventId === id
            ? rebuild()
            : current
        );
        setFocus((current) => (current?.eventId === id ? undefined : current));
      }),
    [rebuild, room, saved, setFocus, setTimeline]
  );
  useLayoutEffect(() => {
    if (!eventId || !saved) return;
    return subscribe(room.roomId, (events) => {
      if (
        !events ||
        room.getMyMembership() !== 'join' ||
        room.getKnownEvent(eventId) !== saved ||
        room.findTimelineEventById(eventId)
      )
        return;
      if (events.includes(saved)) return repaint();
      if (shownEditId) {
        const redaction = events.find(
          (event) =>
            event.isRedaction() &&
            (event.getAssociatedId() ?? event.getWireContent().redacts) === shownEditId
        );
        if (!redaction) return;
        // A committed page can name only the bundled edit. Apply the usual cache revision to this row,
        // not a live redaction judged against today's room power levels.
        if (saved.replacingEvent()?.getId() === shownEditId)
          hydrateCachedEvents({ room, events: [saved, redaction] });
        if (saved.replacingEvent()?.getId() !== shownEditId) repaint();
      }
    });
  }, [eventId, repaint, room, saved, shownEditId, subscribe]);
};

/** Resolve one saved message without putting it or its neighbours on an SDK timeline. */
export const openCachedRoomPermalink = async (
  mx: MatrixClient,
  room: Room,
  lease: CacheStoreWriteLease,
  eventId: string,
  isCurrentRoute: () => boolean,
  isRenderable: (event: MatrixEvent) => boolean,
  open: (target: ReturnType<typeof registerScopedKnownEvent>) => boolean
): Promise<boolean> => {
  const { sessionId } = lease;
  const isCurrent = () =>
    lease.roomId === room.roomId &&
    isCurrentRoute() &&
    room.getMyMembership() === 'join' &&
    isCacheStoreWriteLeaseCurrent(lease);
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
