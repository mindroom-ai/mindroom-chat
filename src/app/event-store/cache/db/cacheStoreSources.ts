import type { IEvent } from 'matrix-js-sdk';
import { mergeRawEventRevisions } from '../../../matrix/rawEventRevision';
import { isOtherRoomEvent } from './cacheStoreNormalize';
import {
  buildMetaKey,
  EVENTS_BY_ROOM_EVENT_INDEX,
  EVENTS_STORE,
  META_STORE,
  type CachedEventRecord,
  type CachedMetaRecord,
} from './cacheStoreSchema';

type CommittedSource = {
  readonly roomId: string;
  copies: IDBRequest<CachedEventRecord[]>;
  root: IDBRequest<CachedMetaRecord | undefined>;
};

/** Queue both source reads in the caller's transaction without taking over its lifecycle. */
export function committedSourceReader(txn: IDBTransaction, roomId: string) {
  const events = txn.objectStore(EVENTS_STORE).index(EVENTS_BY_ROOM_EVENT_INDEX);
  const meta = txn.objectStore(META_STORE);
  return (id: string): CommittedSource => ({
    roomId,
    copies: events.getAll([roomId, id]) as IDBRequest<CachedEventRecord[]>,
    root: meta.get(buildMetaKey(roomId, id)) as IDBRequest<CachedMetaRecord | undefined>,
  });
}

/** A foreign root hides every copy in room projections; a foreign row contributes nothing. */
export function mergeCommittedSource(
  { copies, root, roomId }: CommittedSource,
  policy: 'room' | 'all-stored',
  visit?: (raw: Partial<IEvent>, scope?: string) => void
) {
  let raw = root.result?.rootEvent;
  if (policy === 'room' && isOtherRoomEvent(raw, roomId))
    return { raw: undefined, foreignRoot: true };
  if (raw) visit?.(raw);
  for (const { rawEvent, scope } of copies.result) {
    if (policy === 'room' && isOtherRoomEvent(rawEvent, roomId)) continue;
    visit?.(rawEvent, scope);
    raw = mergeRawEventRevisions(raw, rawEvent);
  }
  return { raw, foreignRoot: false };
}
