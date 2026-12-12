import type { MatrixEvent, Room } from 'matrix-js-sdk';

/** The SDK compares both unthreaded receipts and receipts on this event's own timeline. */
export const getJoinedEventReaders = (
  room: Room,
  event: MatrixEvent,
  myUserId?: string | null
): string[] => {
  const eventId = event.getId();
  if (!eventId) return [];
  const sender = event.getSender();
  return room
    .getJoinedMembers()
    .map(({ userId }) => userId)
    .filter(
      (userId) => userId !== myUserId && userId !== sender && room.hasUserReadEvent(userId, eventId)
    );
};

export const getEventReadersById = (
  room: Room,
  eventId: string,
  myUserId?: string | null
): string[] => {
  const event = room.findEventById(eventId);
  return event ? getJoinedEventReaders(room, event, myUserId) : [];
};

export const sameReaders = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((userId, index) => userId === b[index]);
