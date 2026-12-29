import { EventStatus, EventType, type IEvent, type MatrixEvent, type Thread } from 'matrix-js-sdk';
import { getFinishingEdit } from './threadFinishingEdit';
import { getRootThreadBundle, readPlaintextThreadBundleEvent } from './threadBundleEvent';
import { isVisibleThreadReplyEvent } from './threadReplyVisibility';
import { isRecord } from '../lib/isRecord';
import { isEventId } from '../lib/matrixIds';
import { matchesEnum } from '../lib/matchesEnum';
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
  target?: MatrixEvent
): boolean => {
  const { room, serverThreadSummary: listing } = thread;
  const covers = (id: string | undefined) =>
    id === target?.getId() || held.some((event) => event.getId() === id);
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
  const opaqueTs = (event: Partial<IEvent>, relation: string, id: string) => {
    const { event_id, sender, origin_server_ts: time, room_id, state_key, unsigned } = event;
    const link: unknown = event.content?.['m.relates_to'];
    return isEventId(event_id) &&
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
      ? time
      : -Infinity;
  };
  if (
    latest &&
    matchesEnum(latest.type, EventType.RoomMessageEncrypted) &&
    opaqueTs(latest, 'm.thread', thread.id) > -Infinity
  ) {
    const id = latest.event_id;
    const copies = [
      thread.findEventById?.(id),
      room.findEventById?.(id),
      thread.replyToEvent,
      retained,
    ];
    const contradicts = (copy: MatrixEvent | null | undefined) =>
      copy?.getId() === id &&
      (opaqueTs(copy.event, 'm.thread', thread.id) !== latest.origin_server_ts ||
        copy.getWireType() !== latest.type ||
        copy.getSender() !== latest.sender ||
        (!isUndecrypted(copy) && !isThreadTailReply(copy, thread)));
    if (!copies.some(contradicts)) {
      if (latest.origin_server_ts > ts && id !== target?.relationEventId && !covers(id))
        return true;
      const edit = getSameSenderBundledEdit(latest);
      if (
        edit &&
        edit.type === latest.type &&
        opaqueTs(edit, 'm.replace', id) > ts &&
        !covers(edit.event_id) &&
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
