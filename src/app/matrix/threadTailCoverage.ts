import { EventStatus, EventType, type IEvent, type MatrixEvent, type Thread } from 'matrix-js-sdk';
import { getFinishingEdit } from './threadFinishingEdit';
import { getRootThreadBundle, readPlaintextThreadBundleEvent } from './threadBundleEvent';
import { isVisibleThreadReplyEvent } from './threadReplyVisibility';
import { isRecord } from '../lib/isRecord';
import { isEventId } from '../lib/matrixIds';
import { isFinishingEdit, isNonCountingWireActivity } from './client/syncedEdits';
import { getRetainedThreadSummaryReply } from './client/unopenedThreadEdits';
import { getSameSenderBundledEdit } from './editEvent';
import { isKnownRedactedEventId } from './eventRevision';
import { isFoldedSecretRequestEvent } from './protocol/secretRequestPreview';
import { isSilentScheduledEvent, isSilentScheduledRawEvent } from './protocol/silentScheduleRun';
import { isThreadSummaryEvent, isUndecrypted } from './protocol/threadSummary';

export const isThreadTailReply = (event: MatrixEvent, { room }: Thread) =>
  isVisibleThreadReplyEvent(event, room) &&
  !isThreadSummaryEvent(event) &&
  !isFoldedSecretRequestEvent(event, room.myUserId, room);

/** A listed tail can outpace the SDK's held timeline. Evidence vetoes clearing, never picks a target. */
export const hasUnheldThreadActivityAfter = (
  thread: Thread,
  ts: number,
  held: readonly MatrixEvent[],
  target?: MatrixEvent,
  readPositions?: ReadonlyMap<string | undefined, number>
): boolean => {
  const { room, serverThreadSummary: listing } = thread;
  const covers = (id: string | undefined) =>
    id === target?.getId() || readPositions?.has(id) || held.some((event) => event.getId() === id);
  const follows = (event: MatrixEvent | undefined) =>
    event &&
    isEventId(event.getId()) &&
    (!event.status || event.status === EventStatus.SENT) &&
    !isSilentScheduledEvent(event, room) &&
    !covers(event.getId()) &&
    (event.getTs() > ts || (!!target && event.getTs() === ts));
  const replyFollows = (reply: MatrixEvent | null | undefined) =>
    reply &&
    !isUndecrypted(reply) &&
    isThreadTailReply(reply, thread) &&
    ((reply.getId() !== target?.relationEventId && follows(reply)) ||
      follows(getFinishingEdit(reply, thread)));
  const retained = getRetainedThreadSummaryReply(thread);
  if (replyFollows(thread.replyToEvent) || replyFollows(retained)) return true;

  // Only the standard slot on the actual listing can vouch for an opaque reply or edit.
  const latest = listing?.latest_event;
  const isOpaqueRelation = (event: Partial<IEvent>, relation: string, id: string) => {
    const {
      event_id,
      sender,
      origin_server_ts: time,
      room_id,
      state_key,
      unsigned,
      content,
    } = event;
    const link: unknown = content?.['m.relates_to'];
    return (
      event.type === EventType.RoomMessageEncrypted &&
      isEventId(event_id) &&
      event_id !== id &&
      typeof sender === 'string' &&
      !!sender &&
      typeof time === 'number' &&
      Number.isFinite(time) &&
      (room_id === undefined || room_id === room.roomId) &&
      state_key === undefined &&
      !unsigned?.redacted_because &&
      !isKnownRedactedEventId(room, event_id) &&
      isRecord(link) &&
      link.rel_type === relation &&
      link.event_id === id &&
      !isSilentScheduledRawEvent(event, room)
    );
  };
  const sameOpaqueRelation = (
    copy: MatrixEvent,
    raw: Partial<IEvent>,
    relation: string,
    id: string
  ) =>
    copy.getSender() === raw.sender &&
    copy.getTs() === raw.origin_server_ts &&
    isOpaqueRelation(copy.event, relation, id);
  // A distinct listed event at the same timestamp has no proven order relative to the read.
  const opaqueFollows = (event: Partial<IEvent>) =>
    (event.origin_server_ts ?? -Infinity) >= ts &&
    !covers(event.event_id) &&
    !isNonCountingWireActivity(event.content ?? {});
  if (latest && isOpaqueRelation(latest, 'm.thread', thread.id)) {
    const id = latest.event_id;
    const copies = [
      thread.findEventById?.(id),
      room.findEventById?.(id),
      thread.replyToEvent,
      retained,
    ];
    const contradicts = (copy: MatrixEvent | null | undefined) =>
      copy?.getId() === id &&
      (!sameOpaqueRelation(copy, latest, 'm.thread', thread.id) ||
        (!isUndecrypted(copy) && !isThreadTailReply(copy, thread)));
    if (!copies.some(contradicts)) {
      if (id !== target?.relationEventId && opaqueFollows(latest)) return true;
      const edit = getSameSenderBundledEdit(latest);
      // Markerless ciphertext can be either a finish or a correction. Keep the fallback until
      // the edit is held or can be classified; an opaque edit is never a readable finish.
      const copy =
        edit?.event_id &&
        (thread.findEventById?.(edit.event_id) ?? room.findEventById?.(edit.event_id));
      if (
        edit &&
        isOpaqueRelation(edit, 'm.replace', id) &&
        opaqueFollows(edit) &&
        (!copy ||
          (sameOpaqueRelation(copy, edit, 'm.replace', id) &&
            !isNonCountingWireActivity(copy.getWireContent()) &&
            (isUndecrypted(copy) || isFinishingEdit(copy)))) &&
        !held.some(
          (event) => event.getId() === id && event.replacingEvent()?.getId() === edit.event_id
        )
      )
        return true;
    }
  }
  const root = getRootThreadBundle(thread.rootEvent ?? room.findEventById?.(thread.id));
  return [listing, root].some((bundle) =>
    (['latest_event', 'io.mindroom.latest_reply'] as const).some((key) =>
      replyFollows(readPlaintextThreadBundleEvent(room, thread.id, bundle, key))
    )
  );
};
