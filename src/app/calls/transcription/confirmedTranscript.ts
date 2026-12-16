import { MatrixEvent, RelationType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { collectMessageEdits, getLatestEdit } from '../../matrix/room';
import { readCallRow } from '../../matrix/protocol/callRow';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import type { ExternalCallReceipt } from './externalCall';

const liveEvents = (room: Room) => room.getLiveTimeline().getEvents();

const trustedMessage = (event: MatrixEvent, room: Room) =>
  event.getType() === 'm.room.message' &&
  !event.isRedacted() &&
  isTrustedMindroomAgent(event.getSender(), room.myUserId, room);

const externalRow = (content: Record<string, unknown>, callId: string) => {
  const row = readCallRow(content);
  return row?.callId === callId && row.source === 'external' ? row : undefined;
};

const finalEditTarget = (event: MatrixEvent, room: Room, receipt: ExternalCallReceipt) => {
  const id = event.getRelation()?.event_id;
  const content = event.getOriginalContent()['m.new_content'];
  if (
    typeof id === 'string' &&
    id.startsWith('$') &&
    (receipt.rowEventId === null || receipt.rowEventId === id) &&
    event.getId()?.startsWith('$') &&
    event.getRoomId() === room.roomId &&
    event.isRelation(RelationType.Replace) &&
    trustedMessage(event, room) &&
    isRecord(content) &&
    externalRow(content, receipt.callId)?.ended?.transcriptEventId
  )
    return id;
  return undefined;
};

const rootWasRedacted = (room: Room, id: string) =>
  isKnownRedactedEventId(room, id) ||
  liveEvents(room).some((event) => event.isRedaction() && event.getAssociatedId() === id);

/** A leave response only closes ingestion. A trusted room row edit is the delivery receipt. */
export function deliveredRow(
  mx: MatrixClient,
  roomId: string,
  callId: string,
  rowId: string | null
) {
  const room = mx.getRoom(roomId);
  if (!room || room.getMyMembership() !== 'join') return undefined;
  const events = liveEvents(room);
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const id = event?.getId();
    if (
      !id?.startsWith('$') ||
      (rowId !== null && id !== rowId) ||
      !event ||
      event.isRelation(RelationType.Replace) ||
      !trustedMessage(event, room)
    )
      continue;
    if (!externalRow(event.getOriginalContent(), callId)) continue;
    // Like the timeline, use only the replacement the SDK applied to this sender's root.
    const replacement = event.replacingEvent();
    if (replacement && (replacement.isRedacted() || replacement.getSender() !== event.getSender()))
      continue;
    if (externalRow(event.getContent(), callId)?.ended?.transcriptEventId) return id;
  }
  return undefined;
}

export function awaitTranscript(
  mx: MatrixClient,
  roomId: string,
  receipt: ExternalCallReceipt,
  signal: AbortSignal
) {
  return new Promise<string | undefined>((resolve) => {
    const done = new AbortController();
    const until = AbortSignal.any([signal, done.signal, AbortSignal.timeout(90_000)]);
    if (until.aborted) {
      resolve(undefined);
      return;
    }
    const stop = (id?: string) => {
      clearInterval(timer);
      until.removeEventListener('abort', abort);
      done.abort();
      resolve(id);
    };
    const abort = () => stop();
    let requested = false;
    const recover = async (room: Room, edit: MatrixEvent, id: string) => {
      let root = room.findEventById(id);
      if (!root) {
        if (requested || rootWasRedacted(room, id)) return;
        requested = true; // Local checks can repeat; the trusted edit permits only one root fetch.
        const raw = await mx.fetchRoomEvent(roomId, id, { abortSignal: until });
        if (!raw || until.aborted) return;
        root = room.findEventById(id) ?? new MatrixEvent(raw);
      }
      const events = liveEvents(room);
      // An edit is not a receipt by itself. Check the actual root and the current edit after the gap.
      if (
        until.aborted ||
        mx.getRoom(roomId) !== room ||
        room.getMyMembership() !== 'join' ||
        events.includes(root) ||
        !events.includes(edit) ||
        finalEditTarget(edit, room, receipt) !== id ||
        root.getId() !== id ||
        root.getRoomId() !== roomId ||
        root.isRelation(RelationType.Replace) ||
        !trustedMessage(root, room) ||
        root.getSender() !== edit.getSender() ||
        rootWasRedacted(room, id) ||
        !externalRow(root.getOriginalContent(), receipt.callId)
      )
        return;
      const latest = getLatestEdit(
        root,
        collectMessageEdits(id, root, room.getUnfilteredTimelineSet(), edit)
      );
      if (latest?.getId() === edit.getId()) stop(id);
    };
    const check = () => {
      const id = deliveredRow(mx, roomId, receipt.callId, receipt.rowEventId);
      if (id !== undefined) return stop(id);
      const room = mx.getRoom(roomId);
      if (!room || room.getMyMembership() !== 'join') return;
      const edit = liveEvents(room).findLast((event) => finalEditTarget(event, room, receipt));
      const target = edit && finalEditTarget(edit, room, receipt);
      if (edit && target) void recover(room, edit, target).catch(() => undefined);
    };
    const timer = setInterval(check, 1_500);
    until.addEventListener('abort', abort, { once: true });
    check();
  });
}
