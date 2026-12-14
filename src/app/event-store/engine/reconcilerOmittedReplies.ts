import type { IEvent, MatrixClient } from 'matrix-js-sdk';
import to from 'await-to-js';
import { abortDeadline } from '../../lib/combineAbortSignals';
import { collectExplicitRedactedEventIds } from '../../matrix/eventRevision';
import { isLocalEchoEventId } from '../threads/threadRouteUtils';

export const isRawThreadReply = (
  rawEvent: Partial<IEvent>,
  threadId: string
): rawEvent is Partial<IEvent> & { event_id: string } => {
  const eventId = rawEvent.event_id;
  if (typeof eventId !== 'string' || eventId.length === 0 || eventId === threadId) return false;
  const relatesTo = rawEvent.content?.['m.relates_to'];
  return relatesTo?.rel_type === 'm.thread' && relatesTo.event_id === threadId;
};

/** An exhausted /relations scan can omit both a redacted reply and its redaction. */
export const verifyOmittedThreadReplies = async ({
  mx,
  roomId,
  threadId,
  cachedEvents,
  fetchedEvents,
  signal,
  current,
  limit,
  timeoutMs,
}: {
  mx: MatrixClient;
  roomId: string;
  threadId: string;
  cachedEvents: readonly Partial<IEvent>[];
  fetchedEvents: readonly Partial<IEvent>[];
  signal: AbortSignal;
  current: () => boolean;
  limit: number;
  timeoutMs: number;
}): Promise<Partial<IEvent>[]> => {
  const skipIds = collectExplicitRedactedEventIds(fetchedEvents);
  fetchedEvents.forEach(({ event_id }) => {
    if (event_id) skipIds.add(event_id);
  });

  // Bound the entire batch, keeping at most one by-ID request in flight.
  const deadline = abortDeadline(timeoutMs, signal);
  const confirmed: Partial<IEvent>[] = [];
  let remaining = limit;
  try {
    for (const raw of cachedEvents) {
      if (!current() || deadline.signal.aborted || remaining === 0) break;
      if (!isRawThreadReply(raw, threadId)) continue;
      const id = raw.event_id;
      // SDK/hydrated redaction state says nothing about the retained cache row.
      if (raw.unsigned?.redacted_because || skipIds.has(id) || isLocalEchoEventId(id)) continue;
      skipIds.add(id);
      remaining -= 1;
      // eslint-disable-next-line no-await-in-loop -- At most one direct lookup in flight.
      const [, refreshed] = await to(
        mx.fetchRoomEvent(roomId, id, { abortSignal: deadline.signal })
      );
      if (!current() || deadline.signal.aborted) break;
      // Omission, errors and unredacted responses are not repair evidence.
      if (
        refreshed?.event_id === id &&
        (refreshed.room_id === undefined || refreshed.room_id === roomId) &&
        refreshed.unsigned?.redacted_because
      ) {
        confirmed.push({ ...refreshed, room_id: roomId });
      }
    }
  } finally {
    deadline.stop();
  }
  return confirmed;
};
