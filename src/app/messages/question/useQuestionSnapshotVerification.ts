import { useEffect, useState } from 'react';
import {
  ClientEvent,
  EventType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { isEventId } from '../../lib/matrixIds';
import { getRedactionTargetId } from '../../matrix/eventRevision';
import type { ShownQuestion } from '../../matrix/protocol/interactiveQuestion';

/** A sync redaction of an unseen event is only a hint. Check the exact IDs with the homeserver. */
export function useQuestionSnapshotVerification(
  mx: MatrixClient,
  room: Room | null,
  snapshot: ShownQuestion | undefined
): boolean {
  const missing = (event?: MatrixEvent) => {
    const id = event?.getId();
    return isEventId(id) && !room?.findEventById?.(id) ? id : undefined;
  };
  const originalId = missing(snapshot?.event);
  const editId = missing(snapshot?.edit);
  const key = `${originalId ?? ''}\0${editId ?? ''}`;
  const [verified, setVerified] = useState<{ room: Room; key: string }>();
  useEffect(() => {
    if (!room || (!originalId && !editId)) return undefined;
    const ids = [originalId, editId].filter((id) => id !== undefined);
    let pending: AbortController | undefined;
    const check = async () => {
      setVerified(undefined);
      pending?.abort();
      pending = new AbortController();
      const { signal: abortSignal, stop } = abortDeadline(10_000, pending.signal);
      const intact = await Promise.all(
        ids.map(async (id) => {
          const raw = await mx.fetchRoomEvent(room.roomId, id, { abortSignal });
          return (
            raw.event_id === id &&
            (!raw.room_id || raw.room_id === room.roomId) &&
            !raw.unsigned?.redacted_because &&
            raw.type === EventType.RoomMessage &&
            typeof raw.content?.msgtype === 'string' &&
            typeof raw.content.body === 'string'
          );
        })
      )
        .then(
          (results) => results.every(Boolean),
          () => false
        )
        .finally(stop);
      if (!abortSignal.aborted && intact) setVerified({ room, key });
    };
    const onRedaction = (event: MatrixEvent) => {
      const target = getRedactionTargetId(event);
      if (target && event.getRoomId() === room.roomId && ids.includes(target)) void check();
    };
    mx.on(ClientEvent.Event, onRedaction);
    void check();
    return () => {
      mx.off(ClientEvent.Event, onRedaction);
      pending?.abort();
    };
  }, [mx, room, originalId, editId, key]);
  return (!originalId && !editId) || (verified?.room === room && verified.key === key);
}
