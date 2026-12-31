import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import {
  getStreamStatusFromContent,
  hasOwnTerminalStreamMetadata,
  readOwnReplyPhase,
  readReplyPhase,
  TERMINAL_STREAM_STATUSES,
  type ReplyPhase,
} from '../protocol/aiRun';
import { isEventOrderedAfter, isEventOrderedAfterKey } from '../editEvent';
import {
  canReadAgentWireMetadata,
  getEventTrustRoomId,
  isUsableEdit,
} from '../protocol/untrustedContent';
import { isClientDeactivated } from './closeClient';
import { isRecord } from '../../lib/isRecord';

// The SDK puts an edit on its message, and among the message's relations, only once it decrypted
// the edit, and never one it cannot decrypt. So a device without the key of an edit never learned
// of it: a row showed no note on an edit it could not read until a reload brought the server's
// bundled copy (P2-e2ee-F006), a device without the room's keys showed a stopped reply as
// streaming for good (P2-e2ee-F002), and unread counts depended on the order things decrypted in
// (P2-lane2-F005). This keeps, per message, the newest edit the sync brought and the edit that
// finished an agent's streamed reply, readable or not: the relation and MindRoom's stream status
// stay outside the encrypted payload.

/**
 * Messages each map keeps. A full map drops the message it heard of longest ago, and no more:
 * what the readers read of every other message stays as it was, and they are told of the dropped
 * one (`onSyncedEditForgotten`).
 */
const REMEMBERED_LIMIT = 5000;

const forgottenListeners = new Set<(messageId: string) => void>();
type EditListener = (mx: MatrixClient, edit: MatrixEvent, targetId: string) => void;
export type EditTargetOwner = (room: Room, targetId: string) => string | undefined;
const editListeners = new Set<{ listener: EditListener; owner: EditTargetOwner | undefined }>();

/** A reader of detached events cannot wait for the SDK to apply their replacement. */
export const onSyncedEdit = (listener: EditListener, owner?: EditTargetOwner) => {
  const subscription = { listener, owner };
  editListeners.add(subscription);
  return () => {
    editListeners.delete(subscription);
  };
};

const replacementTarget = (event: MatrixEvent): string | undefined => {
  const relation: unknown = event.getWireContent()['m.relates_to'];
  if (isRecord(relation) && relation.rel_type === RelationType.Replace && !event.isRedacted())
    return typeof relation.event_id === 'string' ? relation.event_id : undefined;
  return undefined;
};

/** Resolve an unopened edit target that the SDK's timeline lookup could not find. */
export const getUnplacedEditThread = (
  room: Room,
  eventOrId: MatrixEvent | string,
  retainedOwner?: EditTargetOwner
): string | undefined => {
  const target = typeof eventOrId === 'string' ? eventOrId : replacementTarget(eventOrId);
  if (!target) return undefined;
  const thread =
    room.getThread(target) ?? room.getThreads().find((t) => t.replyToEvent?.getId() === target);
  if (thread) return thread.id;
  let found = retainedOwner?.(room, target);
  for (const { owner } of editListeners) {
    const id = owner?.(room, target);
    if (!id) continue;
    if (found && found !== id) return undefined;
    found = id;
  }
  return found;
};

/**
 * Calls `listener` with each message a full map drops: what this module says of that message may
 * differ from then on, and no event of a room tells so. Returns a function that stops it.
 */
export const onSyncedEditForgotten = (listener: (messageId: string) => void): (() => void) => {
  forgottenListeners.add(listener);
  return () => {
    forgottenListeners.delete(listener);
  };
};

/** Keeps `value` as the map's newest entry; a `Map` lists its entries oldest first. */
const keepNewest = <Value>(
  map: Map<string, Value>,
  key: string,
  value: Value,
  messageIdOf = (key: string) => key
) => {
  map.delete(key);
  if (map.size >= REMEMBERED_LIMIT) {
    const [oldest] = map.keys();
    if (oldest !== undefined) {
      map.delete(oldest);
      forgottenListeners.forEach((listener) => listener(messageIdOf(oldest)));
    }
  }
  map.set(key, value);
};

// By message ID, which no two rooms or accounts share for different events.
const newestEdits = new Map<string, MatrixEvent>();
const finishingEdits = new Map<string, MatrixEvent>();
// Keep a finish even after the edit is redacted. A wrong-sender edit must not overwrite it.
const finishKey = (messageId: string, sender: string) => `${messageId}\0${sender}`;
type EventOrderKey = { ts: number; id: string };
const finishes = new Map<string, EventOrderKey>();
let client: MatrixClient | undefined;

/**
 * A detached copy cannot see a redaction the room applied to an indexed event or its bundle.
 */
const isKnownRedacted = (event: MatrixEvent, id = event.getId()): boolean => {
  if (!id) return false;
  const room = client?.getRoom(event.getRoomId());
  return (
    room?.redactedBundledEdits?.has(id) === true || room?.findEventById?.(id)?.isRedacted() === true
  );
};

/** For presentation, read through the guard; encrypted envelopes are a trusted fallback only. */
const readSynced = <T>(
  event: MatrixEvent,
  read: (content: Record<string, unknown>) => T | undefined
): T | undefined =>
  (isReadable(event) ? read(event.getContent()) : undefined) ??
  (event.isEncrypted?.() && canReadAgentWireMetadata(event.getSender(), getEventTrustRoomId(event))
    ? read(event.getWireContent())
    : undefined);

/** A reply's first event while MindRoom streams it; the server counts only its terminal edit. */
export const isStreamedReply = (event: MatrixEvent): boolean => {
  const wire = getStreamStatusFromContent(event.getWireContent());
  const status =
    wire ??
    (event.isDecryptionFailure()
      ? undefined
      : getStreamStatusFromContent(event.getOriginalContent()));
  return !!status && !TERMINAL_STREAM_STATUSES.has(status);
};

/** Unread accounting follows the server's wire status regardless of the sender's UI trust. */
const isFinishingEdit = (edit: MatrixEvent): boolean => {
  const wire = edit.getWireContent?.() ?? {};
  const status = getStreamStatusFromContent(wire);
  if (status) {
    return TERMINAL_STREAM_STATUSES.has(status) && readOwnReplyPhase(wire) === 'ended';
  }
  if (edit.isDecryptionFailure?.()) return false;
  const content = edit.getContent();
  return hasOwnTerminalStreamMetadata(content);
};

/** Lifecycle evidence from the decoded revision, then the trusted encrypted envelope. */
export const getSyncedReplyPhase = (event: MatrixEvent): ReplyPhase | undefined =>
  readSynced(event, readReplyPhase);

/** Lifecycle evidence on the revision itself, not inherited from a prior checkpoint. */
export const getSyncedOwnReplyPhase = (event: MatrixEvent): ReplyPhase | undefined =>
  readSynced(event, readOwnReplyPhase);

/**
 * The newest edit of the message `eventId` the sync brought, readable or not, unless the room took
 * its redaction while it knew the edit only from the message's bundle.
 */
export const getSyncedEdit = (eventId: string, mx?: MatrixClient): MatrixEvent | undefined => {
  if (mx && mx !== client) return undefined;
  const edit = newestEdits.get(eventId);
  return edit && !edit.isRedacted() && !isKnownRedacted(edit) && !isKnownRedacted(edit, eventId)
    ? edit
    : undefined;
};

/** Whether the client can read `edit`: sent in the clear, or decrypted. */
const isReadable = (edit: MatrixEvent): boolean =>
  !edit.isEncrypted?.() || (!!edit.getClearContent?.() && !edit.isDecryptionFailure?.());

const isNewerEditCopy = (edit: MatrixEvent, known: MatrixEvent): boolean =>
  isEventOrderedAfter(edit, known) ||
  (edit.getId() === known.getId() && isReadable(edit) && !isReadable(known));

/** The latest known replacement by the reply's sender, including edits still encrypted. */
export const getLatestSyncedReplyRevision = (
  roomId: string | undefined,
  replyId: string | undefined,
  sender: string | undefined,
  reply?: MatrixEvent,
  shown?: MatrixEvent
): MatrixEvent | undefined => {
  const applied = shown ?? reply?.replacingEvent?.();
  const current =
    applied && applied.getSender() === sender && !applied.isRedacted?.() ? applied : reply;
  const edit = replyId ? getSyncedEdit(replyId) : undefined;
  return edit &&
    edit.getSender() === sender &&
    edit.getRoomId() === roomId &&
    (!current || current === reply || isNewerEditCopy(edit, current))
    ? edit
    : current;
};

/**
 * The edit of `reply` by its sender that finished its stream, if the client has one. Of two copies
 * of one edit, the readable one: the server's copy bundled with the reply stays encrypted until the
 * reply is shown, while the SDK decrypts the copy the sync brought.
 */
export const getFinishingEdit = (
  reply: MatrixEvent,
  bundled?: MatrixEvent
): MatrixEvent | undefined => {
  if (reply.isRedacted()) return undefined;
  const replyId = reply.getId();
  const remembered = replyId ? finishingEdits.get(replyId) : undefined;
  const candidates = [
    bundled,
    reply.replacingEvent?.(),
    remembered && !isKnownRedacted(remembered, replyId) ? remembered : undefined,
  ];
  return candidates.reduce<MatrixEvent | undefined>((newest, edit) => {
    if (
      !edit ||
      edit.isRedacted() ||
      isKnownRedacted(edit) ||
      edit.getSender() !== reply.getSender() ||
      !isFinishingEdit(edit)
    )
      return newest;
    return !newest || isNewerEditCopy(edit, newest) ? edit : newest;
  }, undefined);
};

/** Phase of the latest known revision, falling back to any shown or remembered finish. */
export const getCurrentReplyPhase = (
  reply: MatrixEvent,
  shown?: MatrixEvent
): ReplyPhase | undefined => {
  const latest = latestRevision(reply, shown);
  return canReadAgentWireMetadata(reply.getSender(), reply.getRoomId?.()) &&
    hasStreamEnded(reply, latest)
    ? 'ended'
    : getSyncedReplyPhase(latest);
};

const latestRevision = (reply: MatrixEvent, shown?: MatrixEvent): MatrixEvent =>
  getLatestSyncedReplyRevision(
    reply.getRoomId?.(),
    reply.getId(),
    reply.getSender(),
    reply,
    shown
  ) ?? reply;

/** A durable finish still counts after redaction, but not after a newer revision resumes. */
export const hasStreamEnded = (reply: MatrixEvent, latest = latestRevision(reply)): boolean => {
  const id = reply.getId();
  const sender = reply.getSender();
  const phase = getSyncedOwnReplyPhase(latest);
  const resumed = phase === 'live' || phase === 'paused' ? latest : undefined;
  if (id && sender && finishedAtOrAfter(id, sender, resumed)) return true;
  const finish = getFinishingEdit(reply);
  return !!finish && (!resumed || !isEventOrderedAfter(resumed, finish));
};

const finishedAtOrAfter = (replyId: string, sender: string, revision?: MatrixEvent): boolean => {
  const finish = finishes.get(finishKey(replyId, sender));
  return !!finish && (!revision || !isEventOrderedAfterKey(revision, finish.ts, finish.id));
};

/** A synced finish by this client and sender, even if the original reply is off-page. */
export const hasSyncedStreamEnded = (
  mx: MatrixClient,
  replyId: string,
  sender: string,
  latestActive?: MatrixEvent
): boolean => mx === client && finishedAtOrAfter(replyId, sender, latestActive);

const keepNewer = (edits: Map<string, MatrixEvent>, eventId: string, edit: MatrixEvent) => {
  const known = edits.get(eventId);
  if (known && !isNewerEditCopy(edit, known) && !isKnownRedacted(known)) return;
  keepNewest(edits, eventId, edit);
};

const rememberEdit = (mx: MatrixClient, event: MatrixEvent, targetId: string) => {
  const redacted = isKnownRedacted(event);
  if (!redacted) keepNewer(newestEdits, targetId, event);
  if (isFinishingEdit(event)) {
    keepNewer(finishingEdits, targetId, event);
    const sender = event.getSender();
    if (sender && !finishedAtOrAfter(targetId, sender, event)) {
      keepNewest(
        finishes,
        finishKey(targetId, sender),
        { ts: event.getTs(), id: event.getId() ?? '' },
        (key) => key.split('\0')[0] ?? key
      );
    }
  }
  if (!redacted && newestEdits.get(targetId) === event)
    editListeners.forEach(({ listener }) => listener(mx, event, targetId));
};

/** A relist can witness a terminal edit that was never in the room's /sync timeline. */
export const rememberRelistedFinish = (
  mx: MatrixClient,
  room: Room,
  replyId: string,
  edit: MatrixEvent
) => {
  if (
    mx !== client ||
    !mx.clientRunning ||
    isClientDeactivated(mx) ||
    mx.getRoom(room.roomId) !== room
  )
    return;
  if (
    replacementTarget(edit) !== replyId ||
    !isUsableEdit(edit) ||
    !isFinishingEdit(edit) ||
    isKnownRedacted(edit)
  )
    return;
  rememberEdit(mx, edit, replyId);
};

/**
 * Keeps the edits the client's sync brings, in place of another client's; call it before the
 * client starts.
 */
export const keepSyncedEdits = (mx: MatrixClient): (() => void) => {
  newestEdits.clear();
  finishingEdits.clear();
  finishes.clear();
  client = mx;
  const remember = (event: MatrixEvent) => {
    const targetId = replacementTarget(event);
    if (mx === client && targetId) rememberEdit(mx, event, targetId);
  };
  // Forget these copies with the room that records their accepted redactions.
  const forgetRoom = (roomId: string) => {
    if (client !== mx) return;
    for (const edits of [newestEdits, finishingEdits]) {
      edits.forEach((edit, messageId) => {
        if (edit.getRoomId() !== roomId) return;
        edits.delete(messageId);
        const sender = edit.getSender();
        if (sender) finishes.delete(finishKey(messageId, sender));
      });
    }
  };
  mx.on(ClientEvent.Event, remember);
  mx.on(MatrixEventEvent.Decrypted, remember);
  mx.on(ClientEvent.DeleteRoom, forgetRoom);
  return () => {
    mx.removeListener(ClientEvent.Event, remember);
    mx.removeListener(MatrixEventEvent.Decrypted, remember);
    mx.removeListener(ClientEvent.DeleteRoom, forgetRoom);
    if (client === mx) {
      client = undefined;
      newestEdits.clear();
      finishingEdits.clear();
      finishes.clear();
    }
  };
};
