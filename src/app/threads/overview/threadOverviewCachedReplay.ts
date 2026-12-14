import {
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import {
  decryptDetachedEvents,
  type CachedThreadEventPage,
} from '../../event-store/cache/eventRepository';
import { threadEditRevision } from '../../event-store/threads/threadRevision';
import { combineAbortSignals } from '../../lib/combineAbortSignals';
import { releaseDetachedDecryptionsOnAbort } from '../../matrix/client/detachedEventDecryption';
import { getSameSenderBundledEdit, getSerializedReplacementEvent } from '../../matrix/editEvent';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';

// A failed thread reply might be an encrypted title. Keep a bounded set of retry signals
// for the overview, not a second cache of pages or a second title publisher.
const MAX_PENDING_CACHED_REPLIES = 1024;

export const watchCachedOverviewKeys = (
  mx: MatrixClient,
  roomId: string,
  onReady: (rootId: string) => void
) => {
  const pending = new Map<string, MatrixEvent>();
  const forget = (event: MatrixEvent) => {
    event.off(MatrixEventEvent.Decrypted, onDecrypted);
    pending.delete(event.getId()!);
  };
  const onDecrypted = (event: MatrixEvent) => {
    if (event.isDecryptionFailure()) return;
    forget(event);
    const rootId = event.getRelation()?.event_id;
    if (rootId) onReady(rootId);
  };
  return {
    retain: (event: MatrixEvent): boolean => {
      const id = event.getId();
      const relation = event.getRelation();
      if (
        !id ||
        pending.has(id) ||
        event.getRoomId() !== roomId ||
        event.isRedacted() ||
        !event.isDecryptionFailure() ||
        relation?.rel_type !== RelationType.Thread ||
        !relation.event_id
      )
        return false;
      if (pending.size === MAX_PENDING_CACHED_REPLIES) {
        const oldest = pending.values().next().value!;
        forget(oldest);
        releaseDetachedDecryptionsOnAbort(mx, [oldest], AbortSignal.abort());
      }
      pending.set(id, event);
      event.on(MatrixEventEvent.Decrypted, onDecrypted);
      return true;
    },
    stop: () => {
      const copies = [...pending.values()];
      copies.forEach(forget);
      releaseDetachedDecryptionsOnAbort(mx, copies, AbortSignal.abort());
    },
  };
};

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
  signal: AbortSignal,
  retainMissingKey?: (event: MatrixEvent) => boolean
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

  const lifetime = combineAbortSignals(signal);
  const detached = [...copies, ...bundles.values()];
  let release = detached;
  try {
    await decryptDetachedEvents(mx, detached, lifetime.signal);
    if (!signal.aborted && retainMissingKey) {
      // Do not hand off copies the following hydration pass may redact and strip of key metadata.
      const removed = new Set(pages.flatMap((page) => [...(page.removed ?? [])]));
      release = detached.filter((event) => removed.has(event.getId()!) || !retainMissingKey(event));
    }
  } finally {
    lifetime.cleanup();
    releaseDetachedDecryptionsOnAbort(mx, release, AbortSignal.abort());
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
