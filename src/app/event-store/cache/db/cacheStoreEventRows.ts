import type { IEvent } from 'matrix-js-sdk';
import { arePlainValuesEqual } from '../../../lib/arePlainValuesEqual';
import { getSameSenderBundledEdit } from '../../../matrix/editEvent';
import {
  collectEmbeddedRelationEventIds,
  getReplacementRevision,
} from '../../../matrix/eventRevision';
import { EMBED_OWNER_EVENT, EMBED_OWNER_META, buildEmbeddedEventKey } from './cacheStoreSchema';

export const abortTransaction = (transaction: IDBTransaction): void => {
  try {
    transaction.abort();
  } catch {
    // Another request may already have aborted it.
  }
};

/** The root itself, not its reply aggregates or incidental unsigned data. */
const rootRevision = (root?: Partial<IEvent>) => {
  if (!root) return undefined;
  const edit = getSameSenderBundledEdit(root);
  const replacement = getReplacementRevision(root.sender, edit);
  return [
    root.event_id,
    root.origin_server_ts,
    root.sender,
    root.type,
    root.content,
    !!root.unsigned?.redacted_because,
    replacement && [replacement, edit?.type, edit?.content],
  ];
};

export const rootRevisionChanged = (before?: Partial<IEvent>, after?: Partial<IEvent>) =>
  before !== after && !arePlainValuesEqual(rootRevision(before), rootRevision(after));

export const NO_EVENT_IDS: ReadonlySet<string> = new Set();

/** The events an event row's copy embeds: what `EMBEDDED_EVENTS_STORE` lists the row under. */
export const embeddedIdsOfEvent = (rawEvent: Partial<IEvent> | undefined): ReadonlySet<string> =>
  rawEvent ? collectEmbeddedRelationEventIds([rawEvent]) : NO_EVENT_IDS;

/** The same for a meta row's thread root, which is also listed under the root's own ID. */
export const embeddedIdsOfRoot = (rootEvent: Partial<IEvent> | undefined): ReadonlySet<string> => {
  if (!rootEvent) return NO_EVENT_IDS;
  const eventIds = collectEmbeddedRelationEventIds([rootEvent]);
  if (typeof rootEvent.event_id === 'string') eventIds.add(rootEvent.event_id);
  return eventIds;
};

/** Bring one row's keys in `EMBEDDED_EVENTS_STORE` from what it embedded to what it embeds. */
export const listEmbeddedEvents = (
  embeddedStore: IDBObjectStore,
  roomId: string,
  ownerKind: typeof EMBED_OWNER_EVENT | typeof EMBED_OWNER_META,
  ownerKey: string,
  previous: ReadonlySet<string>,
  next: ReadonlySet<string>
): void => {
  previous.forEach((eventId) => {
    if (!next.has(eventId))
      embeddedStore.delete(buildEmbeddedEventKey(roomId, eventId, ownerKind, ownerKey));
  });
  next.forEach((eventId) => {
    if (!previous.has(eventId))
      embeddedStore.put(1, buildEmbeddedEventKey(roomId, eventId, ownerKind, ownerKey));
  });
};
