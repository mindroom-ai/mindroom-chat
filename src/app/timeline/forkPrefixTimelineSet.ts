import type { EventTimelineSet, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';

export { forkPrefixThreadId } from '../event-store/threads/threadFork';

/**
 * The room an event belongs to: for a cross-room fork prefix row, its owning room from the
 * client; otherwise `room`.
 */
export const rowEventRoom = (
  mx: Pick<MatrixClient, 'getRoom'>,
  room: Room,
  event: MatrixEvent,
  prefixThreadId: string | undefined
): Room => {
  if (!prefixThreadId) return room;
  const eventRoomId = event.getRoomId();
  if (!eventRoomId || eventRoomId === room.roomId) return room;
  return mx.getRoom(eventRoomId) ?? room;
};

/**
 * The set a row reads its edits and reactions from: a fork prefix's row reads its parent thread's
 * set in `eventRoom` (falling back to `eventRoom`'s unfiltered room timeline set when no SDK
 * `Thread` exists), and every other row reads its own (`rowTimelineSet`).
 */
export const rowEditTimelineSet = (
  eventRoom: Room,
  prefixThreadId: string | undefined,
  rowTimelineSet: EventTimelineSet
): EventTimelineSet =>
  (prefixThreadId
    ? (eventRoom.getThread(prefixThreadId)?.getUnfilteredTimelineSet() ??
      eventRoom.getUnfilteredTimelineSet?.())
    : undefined) ?? rowTimelineSet;
