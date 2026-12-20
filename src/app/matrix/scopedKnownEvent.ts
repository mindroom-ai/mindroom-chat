import type { MatrixEvent, Room } from 'matrix-js-sdk';

const displayOnlyEvents = new WeakSet<MatrixEvent>();

export const isDisplayOnlyKnownEvent = (room: Room, event: MatrixEvent): boolean => {
  if (!displayOnlyEvents.has(event)) return false;
  const id = event.getId();
  return !!id && room.findTimelineEventById(id) !== event;
};

export const findReceiptKnownEvent = (room: Room | undefined, id: string) => {
  const event = room?.findEventById?.(id);
  return room && event && !isDisplayOnlyKnownEvent(room, event) ? event : undefined;
};

/** Give SDK relations access to a detached row without giving it a timeline position. */
export const registerScopedKnownEvent = (
  room: Room,
  target: MatrixEvent,
  { displayOnly = false } = {}
) => {
  const id = target.getId();
  const wasKnown = id && room.getKnownEvent(id);
  // KnownEventsChanged is synchronous, so mark a new display row before registration.
  const mark = displayOnly && id && !wasKnown;
  if (mark) displayOnlyEvents.add(target);
  const event = room.addKnownEvent(target);
  if (!id || wasKnown || room.getKnownEvent(id) !== event) {
    if (mark) displayOnlyEvents.delete(target);
    return { event };
  }
  return {
    event,
    release: () => {
      if (room.getKnownEvent(id) === event) room.forgetKnownEvent(id);
      if (mark) displayOnlyEvents.delete(target);
    },
  };
};
