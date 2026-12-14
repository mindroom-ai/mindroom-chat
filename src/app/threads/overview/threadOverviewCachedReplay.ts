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

export const OVERVIEW_CACHE_EVENT_LIMIT = 32;

export const watchCachedOverviewKeys = (
  mx: MatrixClient,
  roomId: string,
  metadataWindowSize: number,
  onReady: (rootId: string) => void
) => {
  // Budget one metadata window: a page tail and root, with at most one edit bundle per row.
  const maxPending = metadataWindowSize * (OVERVIEW_CACHE_EVENT_LIMIT + 1) * 2;
  const pending = new Map<string, { event: MatrixEvent; rootId: string }>();
  const forget = (event: MatrixEvent) => {
    event.off(MatrixEventEvent.Decrypted, onDecrypted);
    pending.delete(event.getId()!);
  };
  const onDecrypted = (event: MatrixEvent) => {
    if (event.isDecryptionFailure()) return;
    const rootId = pending.get(event.getId()!)?.rootId;
    forget(event);
    if (rootId) onReady(rootId);
  };
  return {
    retain: (rootId: string, event: MatrixEvent): boolean => {
      const id = event.getId();
      const relation = event.getRelation();
      if (
        maxPending <= 0 ||
        !id ||
        pending.has(id) ||
        event.getRoomId() !== roomId ||
        event.isRedacted() ||
        !event.isDecryptionFailure() ||
        typeof event.getWireContent().session_id !== 'string' ||
        !relation?.event_id ||
        (relation.rel_type !== RelationType.Replace &&
          !(relation.rel_type === RelationType.Thread && relation.event_id === rootId))
      )
        return false;
      if (pending.size === maxPending) {
        const { event: oldest } = pending.values().next().value!;
        forget(oldest);
        releaseDetachedDecryptionsOnAbort(mx, [oldest], AbortSignal.abort());
      }
      pending.set(id, { event, rootId });
      event.on(MatrixEventEvent.Decrypted, onDecrypted);
      return true;
    },
    stop: () => {
      const copies = [...pending.values()].map(({ event }) => event);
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
  pages: ReadonlyMap<string, CachedThreadEventPage>,
  signal: AbortSignal,
  retainMissingKey?: (rootId: string, event: MatrixEvent) => boolean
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
  const copies = new Map<MatrixEvent, string>();
  for (const [rootId, { rootEvent, events }] of pages) {
    for (const raw of rootEvent ? [rootEvent, ...events] : events) {
      copies.set(mapper(raw), rootId);
    }
  }
  const bundles = new Map<MatrixEvent, MatrixEvent>();
  for (const [event, rootId] of [...copies]) {
    try {
      const edit = readBundle(room, event);
      if (edit) {
        bundles.set(event, edit);
        copies.set(edit, rootId);
      }
    } catch {
      // A bad bundle must not block the original or other cached rows.
    }
  }

  const lifetime = combineAbortSignals(signal);
  const events = [...copies.keys()];
  let release = events;
  try {
    await decryptDetachedEvents(mx, events, lifetime.signal);
    if (!signal.aborted && retainMissingKey) {
      // Do not hand off copies the following hydration pass may redact and strip of key metadata.
      const removed = new Set([...pages.values()].flatMap((page) => [...(page.removed ?? [])]));
      release = events.filter(
        (event) => removed.has(event.getId()!) || !retainMissingKey(copies.get(event)!, event)
      );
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
