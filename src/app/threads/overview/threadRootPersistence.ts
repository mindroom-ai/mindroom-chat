import type { IEvent, MatrixEvent, Room } from 'matrix-js-sdk';
import { serializeThreadCacheEvents } from '../../event-store/cache/eventRepository';
import { getSummaryLatestEvent } from '../../event-store/cache/cachedThreadSummary';
import type { EnginePersistFacade } from '../../event-store/engine/enginePersistFacade';
import { isVisibleThreadReplyEvent } from '../../event-store/threads/threadUtils';

const savedRootRevisions = new WeakMap<
  Room,
  { isCurrent: () => boolean; revisions: Map<string, number> }
>();

/** Root revisions saved under the room's cache write lease; a cleared room cache starts over. */
export const getSavedRootRevisions = (
  room: Room,
  isCurrent: () => boolean
): Map<string, number> => {
  const saved = savedRootRevisions.get(room);
  if (saved?.isCurrent()) return saved.revisions;
  const revisions = new Map<string, number>();
  savedRootRevisions.set(room, { isCurrent, revisions });
  return revisions;
};

/** 53-bit string hash (cyrb53): the page keeps a number per root, not its JSON. */
const hashRevision = (value: string): number => {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i += 1) {
    const char = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ char, 2654435761);
    h2 = Math.imul(h2 ^ char, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
};

export const getRootRevision = (room: Room, rootEvent: MatrixEvent): number => {
  const edit = rootEvent.replacingEvent();
  return hashRevision(
    JSON.stringify([
      // Encrypted events serialize as their ciphertext; decrypting one is a new revision.
      rootEvent.getType(),
      rootEvent.isDecryptionFailure(),
      edit?.getType(),
      edit?.isDecryptionFailure(),
      serializeThreadCacheEvents(room, [], rootEvent, { clone: false }),
    ])
  );
};

/** The root and its bundled tile, not proof of a downloaded reply page or complete history. */
export const persistThreadListRoot = (
  room: Room,
  persist: ReturnType<EnginePersistFacade['forRoom']>,
  threadId: string,
  rootEvent: MatrixEvent,
  mapper: (raw: IEvent) => MatrixEvent,
  saved = getSavedRootRevisions(room, persist.isCurrent)
) => {
  if (!persist.isCurrent()) return;
  const revision = getRootRevision(room, rootEvent);
  if (saved.get(threadId) === revision) return;
  saved.set(threadId, revision);
  const latest = getSummaryLatestEvent(rootEvent.event);
  const reply =
    latest && (!latest.room_id || latest.room_id === room.roomId)
      ? mapper({ ...latest, room_id: room.roomId } as IEvent)
      : undefined;
  const replies =
    reply && isVisibleThreadReplyEvent(reply, room) && reply.threadRootId === threadId
      ? [reply]
      : [];
  persist.persistThreadEventCache(threadId, replies, rootEvent);
};
