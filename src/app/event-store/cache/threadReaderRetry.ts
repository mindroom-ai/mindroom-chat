import {
  RelationType,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { getPendingKeyQueue } from '../../matrix/client/detachedEventDecryption';
import { stableSerialize } from '../../matrix/eventRevision';

export type ThreadReaderDomain = 'cache' | 'approvals' | 'reconcile';

// The SDK owns the waiters. These tags can neither keep an event alive nor lead back to a Room.
const scopes = new WeakMap<Room, symbol>();
const owners = new WeakMap<MatrixEvent, { scope: symbol; domain: ThreadReaderDomain }>();

export const invalidateThreadReaderRetries = (room: Room): void => {
  scopes.delete(room);
};

export const forgetThreadReaderRetry = (event: MatrixEvent): boolean => owners.delete(event);

const directEncryptedReply = (wire: Partial<IEvent>, threadId: string, roomId: string) => {
  const relation = wire.content?.['m.relates_to'];
  return (
    wire.type === 'm.room.encrypted' &&
    wire.room_id === roomId &&
    wire.state_key === undefined &&
    wire.redacts === undefined &&
    wire.content?.redacts === undefined &&
    wire.content?.['m.new_content'] === undefined &&
    typeof wire.event_id === 'string' &&
    wire.event_id.startsWith('$') &&
    wire.event_id !== threadId &&
    typeof wire.sender === 'string' &&
    typeof wire.origin_server_ts === 'number' &&
    Number.isFinite(wire.origin_server_ts) &&
    wire.unsigned?.redacted_because === undefined &&
    wire.unsigned?.['m.relations'] === undefined &&
    (wire.unsigned?.age === undefined || Number.isFinite(wire.unsigned.age)) &&
    relation?.rel_type === RelationType.Thread &&
    relation.event_id === threadId
  );
};

const immutableWire = (wire: Partial<IEvent>) => {
  const { unsigned, ...event } = wire;
  const { age: _age, ...metadata } = unsigned ?? {};
  return stableSerialize({ ...event, unsigned: metadata });
};

export const createThreadRetryMapper = (
  mx: MatrixClient,
  room: Room,
  threadId: string,
  domain: ThreadReaderDomain,
  mapEvent: (raw: Partial<IEvent>) => MatrixEvent,
  pageTimestamps?: WeakMap<MatrixEvent, number>
) => {
  const scope = scopes.get(room) ?? Symbol();
  scopes.set(room, scope);
  const owner = { scope, domain };
  return (raw: Partial<IEvent>): MatrixEvent => {
    const session: unknown = raw.content?.session_id;
    if (
      typeof session !== 'string' ||
      !directEncryptedReply(raw, threadId, room.roomId) ||
      scopes.get(room) !== scope ||
      mx.getRoom?.(room.roomId) !== room ||
      room.redactedBundledEdits?.has(raw.event_id!)
    )
      return mapEvent(raw);

    const crypto = mx.getCrypto?.() as CryptoBackend | undefined;
    if (typeof crypto?.decryptEvent !== 'function') return mapEvent(raw);
    const pending = getPendingKeyQueue(mx)?.getEventsPendingRoomKey?.(room.roomId, session);
    // Each reconcile observation needs its own timestamp until the SDK picks a copy.
    const match = pending?.find((candidate) => {
      const tag = owners.get(candidate);
      return (
        tag?.scope === scope &&
        tag.domain === domain &&
        candidate.getId() === raw.event_id &&
        !pageTimestamps?.has(candidate) &&
        !candidate.status &&
        (candidate.isBeingDecrypted() || candidate.isDecryptionFailure()) &&
        !candidate.isRedacted() &&
        !candidate.replacingEvent() &&
        Number.isFinite(candidate.localTimestamp) &&
        candidate.getThread() === (room.findThreadForEvent(candidate) ?? undefined) &&
        immutableWire(candidate.event) === immutableWire(raw)
      );
    });
    if (match) {
      const age = raw.unsigned?.age;
      pageTimestamps?.set(match, age === undefined ? match.getTs() : Date.now() - age);
      // decryptEventIfNeeded skips failed events; approvals still join the in-flight attempt.
      if (!match.isBeingDecrypted()) void match.attemptDecryption(crypto, { isRetry: true });
      return match;
    }
    const event = mapEvent(raw);
    // The SDK can also return a held event. Only tag an actual construction from this observation.
    if (event.event === raw && !event.status && pending) {
      owners.set(event, owner);
      pageTimestamps?.set(event, event.localTimestamp);
    }
    return event;
  };
};
