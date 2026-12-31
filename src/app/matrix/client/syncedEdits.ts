import {
  ClientEvent,
  MatrixEventEvent,
  RelationType,
  type MatrixClient,
  MatrixEvent,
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
import { isEventOrderedAfter, isEventOrderedAfterKey, isKnownRedactedEventId } from '../editEvent';
import {
  canReadAgentWireMetadata,
  getEventTrustRoomId,
  isUsableEdit,
} from '../protocol/untrustedContent';
import { isClientDeactivated } from './closeClient';
import { registerScopedKnownEvent } from '../scopedKnownEvent';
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
 * Calls `listener` when this module withdraws evidence without a timeline update for the target.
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
  messageIdOf = (key: string) => key,
  dispose?: (value: Value | undefined) => void
) => {
  const previous = map.get(key);
  map.delete(key);
  if (map.size >= REMEMBERED_LIMIT) {
    const [oldest] = map.keys();
    if (oldest !== undefined) {
      const dropped = map.get(oldest);
      map.delete(oldest);
      dispose?.(dropped);
      notifyForgotten(messageIdOf(oldest));
    }
  }
  map.set(key, value);
  dispose?.(previous);
};

const notifyForgotten = (id: string) => forgottenListeners.forEach((listener) => listener(id));

type RelistedFinish = { room: Room; edit: MatrixEvent; release: () => void };
type KeptFinish = MatrixEvent | RelistedFinish;
const releaseFinish = (finish?: KeptFinish) => {
  if (finish && !(finish instanceof MatrixEvent)) finish.release();
};

// By message ID, which no two rooms or accounts share for different events.
const newestEdits = new Map<string, MatrixEvent>();
const finishingEdits = new Map<string, KeptFinish>();
// Keep a finish even after the edit is redacted. A wrong-sender edit must not overwrite it.
const finishKey = (messageId: string, sender: string) => `${messageId}\0${sender}`;
type EventOrderKey = { ts: number; id: string; relistedRoom?: string };
const finishes = new Map<string, EventOrderKey>();
let client: MatrixClient | undefined;
let acceptingRelists = false;

const isKnownRedacted = (event: MatrixEvent) => {
  const id = event.getId();
  return !!id && isKnownRedactedEventId(client?.getRoom(event.getRoomId()), id);
};

const readFinish = (replyId: string, entry = finishingEdits.get(replyId)) => {
  if (!entry || entry instanceof MatrixEvent) return entry;
  const { room, edit } = entry;
  const id = edit.getId();
  // A promoted SDK copy replaces our display row, not the other way around.
  return id &&
    !edit.isRedacted() &&
    room.findEventById(id) === edit &&
    !isKnownRedactedEventId(room, replyId)
    ? edit
    : undefined;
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

/** The newest known edit of the message `eventId`, whether synced or recovered by a relist. */
export const getSyncedEdit = (eventId: string, mx?: MatrixClient): MatrixEvent | undefined => {
  if (mx && mx !== client) return undefined;
  const edit = newestEdits.get(eventId);
  const synced = edit && !edit.isRedacted() && !isKnownRedacted(edit) ? edit : undefined;
  const finish = finishingEdits.get(eventId);
  const relisted = finish instanceof MatrixEvent ? undefined : readFinish(eventId, finish);
  return relisted && (!synced || isNewerEditCopy(relisted, synced)) ? relisted : synced;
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
  if (reply.isRedacted() || isKnownRedacted(reply)) return undefined;
  const replyId = reply.getId();
  const candidates = [bundled, reply.replacingEvent?.(), replyId ? readFinish(replyId) : undefined];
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

const shouldKeep = (edit: MatrixEvent, known?: MatrixEvent) =>
  !known || known.isRedacted() || isNewerEditCopy(edit, known) || isKnownRedacted(known);

const rememberPhase = (event: MatrixEvent, replyId: string, relistedRoom?: string) => {
  const sender = event.getSender();
  if (sender && !finishedAtOrAfter(replyId, sender, event)) {
    keepNewest(
      finishes,
      finishKey(replyId, sender),
      { ts: event.getTs(), id: event.getId() ?? '', relistedRoom },
      (key) => key.split('\0')[0] ?? key
    );
  }
};

const rememberEdit = (mx: MatrixClient, event: MatrixEvent, targetId: string) => {
  const previous = finishingEdits.get(targetId);
  const known = readFinish(targetId, previous);
  // A sync echo does not need a second copy while the scoped SDK row owns the edit.
  if (!(previous instanceof MatrixEvent) && known?.getId() && known.getId() === event.getId())
    return;
  const redacted = isKnownRedacted(event);
  if (!redacted && shouldKeep(event, newestEdits.get(targetId)))
    keepNewest(newestEdits, targetId, event);
  if (isFinishingEdit(event)) {
    if (shouldKeep(event, known))
      keepNewest(finishingEdits, targetId, event, undefined, releaseFinish);
    rememberPhase(event, targetId);
  }
  if (!redacted && newestEdits.get(targetId) === event)
    editListeners.forEach(({ listener }) => listener(mx, event, targetId));
};

/** A relist can witness a terminal edit that was never in the room's /sync timeline. */
export const rememberRelistedFinish = (mx: MatrixClient, replyId: string, listed: MatrixEvent) => {
  if (!acceptingRelists || mx !== client || !mx.clientRunning || isClientDeactivated(mx)) return;
  const room = mx.getRoom(listed.getRoomId());
  const id = listed.getId();
  if (!room || !id || isKnownRedactedEventId(room, id) || isKnownRedactedEventId(room, replyId))
    return;
  const usable = (edit: MatrixEvent) =>
    replacementTarget(edit) === replyId && isUsableEdit(edit) && isFinishingEdit(edit);
  if (!usable(listed)) return;
  const existing = room.findEventById(id);
  const candidate = existing ?? listed;
  if (
    existing &&
    (existing.getSender() !== listed.getSender() ||
      existing.getWireType() !== listed.getWireType() ||
      !usable(existing))
  )
    return;
  if (!shouldKeep(candidate, readFinish(replyId))) return;
  const scope = existing
    ? { event: existing }
    : registerScopedKnownEvent(room, candidate, { displayOnly: true });
  // The SDK's accepted redaction prunes this row; its relation can no longer tell readers which
  // reply changed. Notify them after the SDK finishes, not while it still holds the text.
  const beforeRedaction = () =>
    queueMicrotask(() => {
      if (finishingEdits.get(replyId) === entry && scope.event.isRedacted())
        notifyForgotten(replyId);
    });
  const entry: RelistedFinish = {
    room,
    edit: scope.event,
    release: () => {
      scope.event.removeListener(MatrixEventEvent.BeforeRedaction, beforeRedaction);
      scope.release?.();
    },
  };
  scope.event.on(MatrixEventEvent.BeforeRedaction, beforeRedaction);
  keepNewest(finishingEdits, replyId, entry, undefined, releaseFinish);
  rememberPhase(scope.event, replyId, room.roomId);
  editListeners.forEach(({ listener }) => listener(mx, scope.event, replyId));
};

const releaseRelistedFinishes = (roomId?: string) => {
  finishingEdits.forEach((finish, replyId) => {
    if (finish instanceof MatrixEvent || (roomId && finish.room.roomId !== roomId)) return;
    finishingEdits.delete(replyId);
    releaseFinish(finish);
  });
  finishes.forEach(({ relistedRoom }, key) => {
    if (relistedRoom && (!roomId || relistedRoom === roomId)) finishes.delete(key);
  });
};

/**
 * Keeps the edits the client's sync brings, in place of another client's; call it before the
 * client starts.
 */
export const keepSyncedEdits = (mx: MatrixClient): (() => void) => {
  finishingEdits.forEach(releaseFinish);
  newestEdits.clear();
  finishingEdits.clear();
  finishes.clear();
  client = mx;
  acceptingRelists = true;
  const remember = (event: MatrixEvent) => {
    const targetId = replacementTarget(event);
    if (mx === client && targetId) rememberEdit(mx, event, targetId);
  };
  // Forget these copies with the room that records their accepted redactions.
  const forgetRoom = (roomId: string) => {
    if (client !== mx) return;
    releaseRelistedFinishes(roomId);
    newestEdits.forEach((edit, messageId) => {
      if (edit.getRoomId() === roomId) newestEdits.delete(messageId);
    });
  };
  mx.on(ClientEvent.Event, remember);
  mx.on(MatrixEventEvent.Decrypted, remember);
  mx.on(ClientEvent.DeleteRoom, forgetRoom);
  return () => {
    mx.removeListener(ClientEvent.Event, remember);
    mx.removeListener(MatrixEventEvent.Decrypted, remember);
    mx.removeListener(ClientEvent.DeleteRoom, forgetRoom);
    if (client === mx) {
      acceptingRelists = false;
      releaseRelistedFinishes();
    }
  };
};
