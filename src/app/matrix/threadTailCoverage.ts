import {
  EventStatus,
  EventType,
  RelationType,
  type IEvent,
  type MatrixEvent,
  type Thread,
} from 'matrix-js-sdk';
import { isEventId } from '../lib/matrixIds';
import { isRecord } from '../lib/isRecord';
import {
  getOpaqueSyncedFinish,
  isFinishingEdit,
  isNonCountingWireActivity,
} from './client/syncedEdits';
import { getRetainedThreadSummaryReply } from './client/unopenedThreadEdits';
import { getSameSenderBundledEdit } from './editEvent';
import { isKnownRedactedEventId } from './eventRevision';
import { isFoldedSecretRequestEvent } from './protocol/secretRequestPreview';
import { isSilentScheduledEvent, isSilentScheduledRawEvent } from './protocol/silentScheduleRun';
import { isThreadLinkMarker } from './protocol/threadLinks';
import { isThreadSummaryEvent, isUndecrypted } from './protocol/threadSummary';
import { getRootThreadBundle, readPlaintextThreadBundleEvent } from './threadBundleEvent';
import { getFinishingEdit } from './threadFinishingEdit';
import { isVisibleThreadReplyEvent } from './threadReplyVisibility';

type ActivityOrder = (id: string, ts: number, parent?: string) => boolean | undefined;

/** Unknown order at a tie can preserve server counts, but is not a local unread event. */
export const threadActivityOrder =
  (
    thread: Thread,
    boundary: number,
    receipts?: ReadonlyMap<string | undefined, number>
  ): ActivityOrder =>
  (id, ts, parent) => {
    if (receipts?.has(id)) return false;
    if (ts !== boundary) return ts > boundary;
    if (!receipts) return false;
    let resolved: boolean | undefined;
    for (const [readId, time] of receipts) {
      if (!readId || time !== boundary) continue;
      if (parent === readId) {
        resolved = true;
        continue;
      }
      const order = thread.timelineSet?.compareEventOrdering(id, readId);
      if (order != null) {
        if (order <= 0) return false;
        resolved = true;
      }
    }
    return resolved;
  };

/** Activity may veto clearing but never supplies a receipt target or readable content. */
export const hasThreadActivity = (
  thread: Thread,
  needsCoverage: ActivityOrder,
  shown: readonly MatrixEvent[] = []
): boolean => {
  const { room, replyToEvent: summary, serverThreadSummary: listing } = thread;
  const retained = getRetainedThreadSummaryReply(thread);
  const root = getRootThreadBundle(thread.rootEvent ?? room.findEventById?.(thread.id));
  const follows = (raw: Partial<IEvent>, parent?: string) =>
    isEventId(raw.event_id) &&
    typeof raw.origin_server_ts === 'number' &&
    Number.isFinite(raw.origin_server_ts) &&
    !isNonCountingWireActivity(raw.content ?? {}) &&
    needsCoverage(raw.event_id, raw.origin_server_ts, parent) !== false;
  const visibleReply = (reply: MatrixEvent) =>
    isVisibleThreadReplyEvent(reply, room) &&
    !isThreadSummaryEvent(reply) &&
    !isFoldedSecretRequestEvent(reply, room.myUserId, room);
  const confirmed = (event: MatrixEvent) =>
    (!event.status || event.status === EventStatus.SENT) &&
    !event.isRedacted() &&
    !isThreadLinkMarker(event) &&
    !isSilentScheduledEvent(event, room);
  const syncedFinishCovers = (parent: MatrixEvent) => {
    const finish = getOpaqueSyncedFinish(room, parent);
    const id = finish?.getId();
    return (
      !!finish &&
      !!id &&
      !isKnownRedactedEventId(room, id) &&
      confirmed(finish) &&
      follows(finish.event, parent.getId())
    );
  };
  const placedActivity = (event: MatrixEvent) => {
    if (!confirmed(event)) return false;
    if (visibleReply(event)) {
      if (follows(event.event)) return true;
      const finish = getFinishingEdit(event, thread);
      if (finish && confirmed(finish) && follows(finish.event, event.getId())) return true;
      return syncedFinishCovers(event);
    }
    return (
      event.threadRootId === thread.id &&
      event.isRelation(RelationType.Replace) &&
      event.relationEventId !== thread.id &&
      isFinishingEdit(event) &&
      follows(event.event, event.relationEventId)
    );
  };
  if (shown.some(placedActivity) || thread.events?.some(placedActivity)) return true;

  const isOpaque = (
    raw: Partial<IEvent>,
    relation: string,
    parent: string
  ): raw is Partial<IEvent> & { event_id: string; origin_server_ts: number } => {
    const link: unknown = raw.content?.['m.relates_to'];
    return (
      raw.type === EventType.RoomMessageEncrypted &&
      isEventId(raw.event_id) &&
      raw.event_id !== parent &&
      typeof raw.origin_server_ts === 'number' &&
      Number.isFinite(raw.origin_server_ts) &&
      typeof raw.sender === 'string' &&
      !!raw.sender &&
      (raw.room_id === undefined || raw.room_id === room.roomId) &&
      raw.state_key === undefined &&
      !raw.unsigned?.redacted_because &&
      !isKnownRedactedEventId(room, raw.event_id) &&
      isRecord(link) &&
      link.rel_type === relation &&
      link.event_id === parent &&
      !isSilentScheduledRawEvent(raw, room)
    );
  };
  const agrees = (copy: MatrixEvent, raw: Partial<IEvent>, relation: string, parent: string) =>
    copy.getId() === raw.event_id &&
    copy.getSender() === raw.sender &&
    copy.getTs() === raw.origin_server_ts &&
    isOpaque(copy.event, relation, parent);
  const opaqueReplyCopies = (raw: Partial<IEvent> & { event_id: string }) => {
    const id = raw.event_id;
    const copies = [thread.findEventById?.(id), room.findEventById?.(id), summary, retained];
    return copies.some(
      (copy) =>
        copy?.getId() === id &&
        (!agrees(copy, raw, 'm.thread', thread.id) || (!isUndecrypted(copy) && !visibleReply(copy)))
    )
      ? undefined
      : copies;
  };
  const summaryActivity = (reply: MatrixEvent | null | undefined) => {
    if (!reply) return false;
    if (!isUndecrypted(reply)) return placedActivity(reply);
    // The SDK accepted this parent, but it cannot contribute a readable reply or target.
    return (
      reply.getRoomId() === room.roomId &&
      confirmed(reply) &&
      isOpaque(reply.event, 'm.thread', thread.id) &&
      !!opaqueReplyCopies(reply.event) &&
      syncedFinishCovers(reply)
    );
  };
  const opaqueTail = (raw: Partial<IEvent> | undefined) => {
    if (!raw || !isOpaque(raw, 'm.thread', thread.id)) return false;
    const id = raw.event_id;
    const copies = opaqueReplyCopies(raw);
    if (!copies) return false;
    if (follows(raw)) return true;
    const edit = getSameSenderBundledEdit(raw);
    if (!edit || !isOpaque(edit, 'm.replace', id) || !follows(edit, id)) return false;
    const copy =
      thread.findEventById?.(edit.event_id) ??
      room.findEventById?.(edit.event_id) ??
      copies
        .map((reply) => reply?.replacingEvent())
        .find((replacement) => replacement?.getId() === edit.event_id);
    // Until an opaque edit can be classified, it could be either a finish or a correction.
    return (
      !copy ||
      (agrees(copy, edit, 'm.replace', id) &&
        !isNonCountingWireActivity(copy.getWireContent()) &&
        (isUndecrypted(copy) || isFinishingEdit(copy)))
    );
  };
  // Only a standard listing or the root's standard entry already accepted by the SDK can
  // vouch for an opaque tail. A raw merged unsigned entry or extension alone cannot do so.
  const rootLatest = isRecord(root) && isRecord(root.latest_event) ? root.latest_event : undefined;
  if (
    opaqueTail(listing?.latest_event) ||
    (summary &&
      rootLatest &&
      agrees(summary, rootLatest, 'm.thread', thread.id) &&
      opaqueTail(rootLatest))
  )
    return true;
  return (
    summaryActivity(summary) ||
    summaryActivity(retained) ||
    [listing, root].some((bundle) =>
      (['latest_event', 'io.mindroom.latest_reply'] as const).some((key) => {
        const reply = readPlaintextThreadBundleEvent(room, thread.id, bundle, key);
        return !!reply && placedActivity(reply);
      })
    )
  );
};
