import { MatrixEvent, type IEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import {
  decryptDetachedEvents,
  type CachedThreadEventPage,
} from '../../event-store/cache/eventRepository';
import { threadEditRevision } from '../../event-store/threads/threadRevision';
import { combineAbortSignals } from '../../lib/combineAbortSignals';
import { getSameSenderBundledEdit, getSerializedReplacementEvent } from '../../matrix/editEvent';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';

const readBundle = (room: Room, event: MatrixEvent): MatrixEvent | undefined => {
  const id = event.getId();
  if (!id || event.isRedacted() || !getSameSenderBundledEdit(event.event)) return undefined;
  const edit = getSerializedReplacementEvent(event);
  const relation = edit?.getRelation();
  if (
    edit &&
    edit.getRoomId() === room.roomId &&
    relation?.rel_type === 'm.replace' &&
    relation.event_id === id &&
    !edit.isRedacted() &&
    !isKnownRedactedEventId(room, edit.getId()!)
  )
    return edit;
  return undefined;
};

/** Read encrypted cached pages and their bundled edits without publishing SDK events. */
export const mapCachedPagesForOverview = async (
  mx: MatrixClient,
  room: Room,
  pages: CachedThreadEventPage[],
  signal: AbortSignal
): Promise<(rawEvent: IEvent) => MatrixEvent> => {
  if (!room.hasEncryptionStateEvent()) {
    const sdkMapper = mx.getEventMapper();
    return (raw) =>
      room.findEventById(raw.event_id) ? new MatrixEvent({ ...raw }) : sdkMapper(raw);
  }

  // The SDK mapper can re-emit Decrypted on the client, restarting the overview read,
  // and can reuse live events when recursing into an unsigned replacement bundle.
  const mapped = new Map<string, MatrixEvent>();
  const mapper = (raw: Partial<IEvent>): MatrixEvent => {
    const known = raw.event_id ? mapped.get(raw.event_id) : undefined;
    if (known) return known;
    const copy = new MatrixEvent({ ...raw });
    if (raw.event_id) mapped.set(raw.event_id, copy);
    return copy;
  };
  const copies = new Set(
    pages.flatMap(({ rootEvent, events }) =>
      (rootEvent ? [rootEvent, ...events] : events).map(mapper)
    )
  );
  const bundles = new Map<MatrixEvent, MatrixEvent>();
  for (const event of copies) {
    try {
      const edit = readBundle(room, event);
      if (edit) bundles.set(event, edit);
    } catch {
      // A bad bundle must not block the original or other cached rows.
    }
  }

  // The completed read keeps preview values, not event objects or missing-key retries.
  const batchLife = new AbortController();
  const lifetime = combineAbortSignals(signal, batchLife.signal);
  try {
    await decryptDetachedEvents(mx, [...copies, ...bundles.values()], lifetime.signal);
  } finally {
    batchLife.abort();
  }
  if (!signal.aborted) {
    for (const [event, edit] of bundles) {
      try {
        if (threadEditRevision(room, event.getId()!, event.getSender(), edit, event.getType()))
          event.makeReplaced(edit);
      } catch {
        // Keep the original if the decrypted bundle cannot be read.
      }
    }
  }
  return mapper;
};
