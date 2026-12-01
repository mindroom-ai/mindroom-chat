import { useEffect } from 'react';
import {
  ClientEvent,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  RoomEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import {
  getSyncedEdit,
  getSyncedStreamStatus,
  hasSyncedStreamEnded,
} from '../../matrix/client/syncedEdits';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import {
  isLiveReplyStatus,
  LIVE_FRAME_EVENT_TYPE,
  parseLiveFrame,
} from '../../matrix/protocol/liveFrame';
import { isEventOrderedAfter } from '../../matrix/room';
import { getLiveReplyStore, type LiveReplyStore } from './liveReplyStore';

/** The patched SDK keeps decryption failures with this id prefix out of its key retries. */
export const SYNTHETIC_EVENT_ID_PREFIX = '$io.mindroom.live.';

const RECENT_REDACTIONS_LIMIT = 500;
const redactionKey = (roomId: string, eventId: string) => `${roomId}\0${eventId}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Hands the content of each `eventType` frame the client syncs to `receive` until the returned
 * function runs. Room and sender come from the sync section that delivered a frame, never from
 * its content, and only MindRoom's own accounts may send frames. In an encrypted room only
 * encrypted frames count, each decrypted as a room event whose id starts with `idPrefix`.
 * One queue keeps frames in arrival order across asynchronous decryption.
 */
export const bindLiveFrames = (
  mx: MatrixClient,
  eventType: string,
  idPrefix: string,
  receive: (roomId: string, sender: string, content: unknown) => void
): (() => void) => {
  let queue = Promise.resolve();
  let syntheticEvents = 0;
  let bound = true;

  const decryptFrame = async (
    roomId: string,
    sender: string,
    encrypted: Record<string, unknown>,
    ts: number
  ): Promise<unknown> => {
    syntheticEvents += 1;
    const event = new MatrixEvent({
      type: 'm.room.encrypted',
      content: encrypted,
      sender,
      room_id: roomId,
      event_id: `${idPrefix}${syntheticEvents}`,
      origin_server_ts: ts,
    });
    await mx.decryptEventIfNeeded(event);
    if (event.isDecryptionFailure() || event.getType() !== eventType) return undefined;
    return event.getContent();
  };

  const onEvent = (event: MatrixEvent) => {
    if (event.getType() !== eventType) return;
    const roomId = event.getRoomId();
    const sender = event.getSender();
    const room = roomId ? mx.getRoom(roomId) : null;
    if (!roomId || !sender || !room) return;
    if (!isMindroomAgentUserIdForViewer(sender, mx.getUserId() ?? undefined)) return;
    const content = event.getContent();
    const encrypted = room.hasEncryptionStateEvent();
    // An encrypted room accepts only encrypted frames.
    if (encrypted && !isRecord(content.encrypted)) return;
    const ts = event.getTs();
    queue = queue
      .then(async () => {
        const frameContent = encrypted
          ? await decryptFrame(roomId, sender, content.encrypted, ts)
          : content;
        if (bound && frameContent !== undefined) receive(roomId, sender, frameContent);
      })
      // A frame that cannot be read is lost like any other; the queue must keep going.
      .catch(() => undefined);
  };

  mx.on(ClientEvent.Event, onEvent);
  return () => {
    bound = false;
    mx.removeListener(ClientEvent.Event, onEvent);
  };
};

const endsLiveReply = (event: MatrixEvent, status = getSyncedStreamStatus(event)): boolean => {
  if (status !== undefined) return !isLiveReplyStatus(status);
  // An unreadable edit without clear stream status says nothing until it decrypts.
  return event.isRelation(RelationType.Replace) && isRecord(event.getContent()['m.new_content']);
};

const latestReplyRevision = (
  roomId: string,
  replyId: string,
  sender: string,
  reply?: MatrixEvent
): MatrixEvent | undefined => {
  const current = reply?.replacingEvent() ?? reply;
  const edit = getSyncedEdit(replyId);
  return edit?.getSender() === sender &&
    edit.getRoomId() === roomId &&
    (!current || isEventOrderedAfter(edit, current))
    ? edit
    : current;
};

/**
 * Feeds the client's `io.mindroom.live` frames into its live reply store until the returned
 * function runs, which also clears the store.
 */
export const bindLiveReplyFrames = (
  mx: MatrixClient,
  store: LiveReplyStore = getLiveReplyStore(mx)
): (() => void) => {
  // A frame already queued for decryption must not bring back a reply the sync just redacted.
  const redacted = new Set<string>();
  const rememberRedaction = (roomId: string, eventId: string) => {
    redacted.add(redactionKey(roomId, eventId));
    if (redacted.size > RECENT_REDACTIONS_LIMIT) {
      const oldest = redacted.values().next().value;
      if (oldest !== undefined) redacted.delete(oldest);
    }
  };
  const forgetRoom = (roomId: string) => {
    const prefix = redactionKey(roomId, '');
    redacted.forEach((key) => {
      if (key.startsWith(prefix)) redacted.delete(key);
    });
  };
  const replyEnded = (
    roomId: string,
    replyId: string,
    sender: string,
    reply?: MatrixEvent
  ): boolean => {
    if (reply && (reply.isRedacted() || reply.getSender() !== sender)) return true;
    const latest = latestReplyRevision(roomId, replyId, sender, reply);
    const status = latest && getSyncedStreamStatus(latest);
    if (latest && endsLiveReply(latest, status)) return true;
    const activeTs = latest && isLiveReplyStatus(status) ? latest.getTs() : undefined;
    return hasSyncedStreamEnded(mx, replyId, sender, activeTs);
  };
  const onReplyRevision = (reply: MatrixEvent) => {
    const roomId = reply.getRoomId();
    const replyId = reply.getId();
    if (!roomId || !replyId) return;
    if (reply.isRedacted()) rememberRedaction(roomId, replyId);
    const sender = store.get(roomId, replyId)?.sender;
    if (sender && replyEnded(roomId, replyId, sender, reply)) store.drop(roomId, replyId);
  };
  const onDurableEvent = (event: MatrixEvent) => {
    const roomId = event.getRoomId();
    if (!roomId) return;
    if (event.isRedaction()) {
      const replyId: unknown = event.getAssociatedId() ?? event.getContent().redacts;
      if (typeof replyId === 'string') {
        // Do not remember a local redaction that may fail or be cancelled.
        if (!event.status) rememberRedaction(roomId, replyId);
        store.drop(roomId, replyId);
      }
      return;
    }
    onReplyRevision(event);
    if (event.isRedacted()) return;
    const relation = event.getRelation();
    if (relation?.rel_type !== RelationType.Replace || typeof relation.event_id !== 'string')
      return;
    const replyId = relation.event_id;
    const sender = store.get(roomId, replyId)?.sender;
    if (!sender || sender !== event.getSender() || !endsLiveReply(event)) return;
    // A late decryption of an older finish does not stop a reply that has since resumed.
    const reply = mx.getRoom(roomId)?.findEventById(replyId);
    const latest = latestReplyRevision(roomId, replyId, sender, reply);
    if (
      latest &&
      isEventOrderedAfter(latest, event) &&
      isLiveReplyStatus(getSyncedStreamStatus(latest))
    ) {
      return;
    }
    store.drop(roomId, replyId);
  };
  mx.on(ClientEvent.Event, onDurableEvent);
  mx.on(MatrixEventEvent.Decrypted, onDurableEvent);
  mx.on(RoomEvent.Redaction, onDurableEvent);
  // The mapper applies a first bundled replacement before it forwards Replaced on that event.
  mx.on(RoomEvent.Timeline, onReplyRevision);
  mx.on(MatrixEventEvent.Replaced, onReplyRevision);
  mx.on(ClientEvent.DeleteRoom, forgetRoom);
  const unbind = bindLiveFrames(
    mx,
    LIVE_FRAME_EVENT_TYPE,
    SYNTHETIC_EVENT_ID_PREFIX,
    (roomId, sender, content) => {
      const frame = parseLiveFrame(content);
      if (!frame || redacted.has(redactionKey(roomId, frame.reply))) return;
      const room = mx.getRoom(roomId);
      if (!room) return;
      if (replyEnded(roomId, frame.reply, sender, room.findEventById(frame.reply))) {
        if (store.get(roomId, frame.reply)?.sender === sender) store.drop(roomId, frame.reply);
        return;
      }
      store.ingest(roomId, sender, frame, Date.now());
    }
  );
  return () => {
    unbind();
    mx.removeListener(ClientEvent.Event, onDurableEvent);
    mx.removeListener(MatrixEventEvent.Decrypted, onDurableEvent);
    mx.removeListener(RoomEvent.Redaction, onDurableEvent);
    mx.removeListener(RoomEvent.Timeline, onReplyRevision);
    mx.removeListener(MatrixEventEvent.Replaced, onReplyRevision);
    mx.removeListener(ClientEvent.DeleteRoom, forgetRoom);
    redacted.clear();
    store.clear();
  };
};

/** Keeps the client's live reply store fed while the client is active. */
export const useBindLiveReplyFrames = (mx: MatrixClient) => {
  useEffect(() => bindLiveReplyFrames(mx), [mx]);
};
