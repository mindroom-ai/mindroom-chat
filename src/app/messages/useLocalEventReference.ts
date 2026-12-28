import { useEffect } from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { ThreadEvent, type Thread } from 'matrix-js-sdk/lib/models/thread';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { useJoinedRoom } from '../matrix/hooks/useJoinedRoom';

/** Observe a reference using local SDK state only, keeping a link in step with sync and redactions. */
export function useLocalEventReference(
  client: MatrixClient,
  roomId: string,
  eventId: string | undefined,
  withThreadLabel = false
) {
  const room = useJoinedRoom(client, roomId);
  const [, refresh] = useForceUpdate();
  const thread = withThreadLabel && eventId ? (room?.getThread?.(eventId) ?? undefined) : undefined;
  const event = eventId ? (room?.findEventById?.(eventId) ?? thread?.rootEvent) : undefined;
  useEffect(() => {
    if (!room?.on) return undefined;
    let mounted = true;
    // BeforeRedaction fires before the event is mutated, even for cache revisions.
    const refreshAfterRedaction = () =>
      queueMicrotask(() => {
        if (mounted) refresh();
      });
    const onTimeline = (event: MatrixEvent) => {
      if (event.getId() === eventId) refresh();
    };
    const onRedaction = (event: MatrixEvent) => {
      if (event.getAssociatedId() === eventId) refresh();
    };
    const onKnownEvents = (_room: Room, ids: readonly string[]) => {
      if (eventId && ids.includes(eventId)) refresh();
    };
    const onThread = (thread: Thread) => {
      if (thread.id === eventId) refresh();
    };
    event?.on(MatrixEventEvent.BeforeRedaction, refreshAfterRedaction);
    room.on(RoomEvent.Name, refresh);
    if (eventId) {
      room.on(RoomEvent.Timeline, onTimeline);
      room.on(RoomEvent.KnownEventsChanged, onKnownEvents);
      room.on(RoomEvent.Redaction, onRedaction);
      room.on(RoomEvent.RedactionCancelled, onRedaction);
      if (withThreadLabel) {
        room.on(RoomStateEvent.Update, refresh);
        room.on(ThreadEvent.New, onThread);
        room.on(ThreadEvent.Update, onThread);
        room.on(ThreadEvent.Delete, onThread);
      }
    }
    return () => {
      mounted = false;
      event?.removeListener(MatrixEventEvent.BeforeRedaction, refreshAfterRedaction);
      room.removeListener(RoomEvent.Name, refresh);
      if (eventId) {
        room.removeListener(RoomEvent.Timeline, onTimeline);
        room.removeListener(RoomEvent.KnownEventsChanged, onKnownEvents);
        room.removeListener(RoomEvent.Redaction, onRedaction);
        room.removeListener(RoomEvent.RedactionCancelled, onRedaction);
        if (withThreadLabel) {
          room.removeListener(RoomStateEvent.Update, refresh);
          room.removeListener(ThreadEvent.New, onThread);
          room.removeListener(ThreadEvent.Update, onThread);
          room.removeListener(ThreadEvent.Delete, onThread);
        }
      }
    };
  }, [room, event, eventId, refresh, withThreadLabel]);

  return { room, event, thread };
}
