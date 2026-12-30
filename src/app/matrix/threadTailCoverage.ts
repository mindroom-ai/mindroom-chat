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
  getSyncedWireFinish,
  isFinishingEdit,
  isNonCountingWireActivity,
} from './client/syncedEdits';
import {
  findReply,
  getBufferedThreadRelations,
  getRetainedThreadSummaryReply,
} from './client/unopenedThreadEdits';
import { getSameSenderBundledEdit } from './editEvent';
import { isKnownRedactedEventId } from './eventRevision';
import { hasOwnTerminalStreamMetadata } from './protocol/aiRun';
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
  const uncoveredSyncedFinish = (parent: Partial<IEvent>) => {
    const finish = getSyncedWireFinish(room, parent);
    const id = finish?.getId();
    return (
      !!finish &&
      !!id &&
      !isKnownRedactedEventId(room, id) &&
      confirmed(finish) &&
      follows(finish.event, parent.event_id)
    );
  };
  const placedActivity = (event: MatrixEvent) => {
    if (!confirmed(event)) return false;
    if (visibleReply(event)) {
      if (follows(event.event)) return true;
      const finish = getFinishingEdit(event, thread);
      if (finish && confirmed(finish) && follows(finish.event, event.getId())) return true;
      return uncoveredSyncedFinish(event.event);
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

  const isWireThreadRelation = (
    raw: Partial<IEvent>,
    relation: string,
    parent: string,
    allowPlaintext = false
  ): raw is Partial<IEvent> & { event_id: string; origin_server_ts: number } => {
    const link: unknown = raw.content?.['m.relates_to'];
    return (
      (raw.type === EventType.RoomMessageEncrypted ||
        (allowPlaintext && raw.type === EventType.RoomMessage)) &&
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
    isWireThreadRelation(copy.event, relation, parent);
  const opaqueTail = (raw: Partial<IEvent> | undefined, allowSyncedFinish = false) => {
    if (!raw || !isWireThreadRelation(raw, 'm.thread', thread.id)) return false;
    const id = raw.event_id;
    const copies = [thread.findEventById?.(id), room.findEventById?.(id), summary, retained];
    if (
      copies.some(
        (copy) =>
          copy?.getId() === id &&
          (!agrees(copy, raw, 'm.thread', thread.id) ||
            (!isUndecrypted(copy) && !visibleReply(copy)))
      )
    )
      return false;
    if (follows(raw) || (allowSyncedFinish && uncoveredSyncedFinish(raw))) return true;
    const edit = getSameSenderBundledEdit(raw);
    if (!edit || !isWireThreadRelation(edit, 'm.replace', id) || !follows(edit, id)) return false;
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
  const displacedFinish = (edit: MatrixEvent) => {
    const parent = edit.relationEventId;
    // The SDK can still own this relation when its original is missing from the live timeline.
    // This evidence can only veto clearing the server count.
    if (
      !isEventId(parent) ||
      parent === thread.id ||
      edit.getRoomId() !== room.roomId ||
      edit.threadRootId !== thread.id ||
      edit.getThread() !== thread ||
      !confirmed(edit) ||
      !isWireThreadRelation(edit.event, RelationType.Replace, parent, true) ||
      isKnownRedactedEventId(room, parent)
    )
      return false;
    const original = findReply(thread, parent) ?? room.findEventById?.(parent);
    if (
      original &&
      (original.getRoomId() !== room.roomId ||
        original.threadRootId !== thread.id ||
        original.getSender() !== edit.getSender() ||
        !confirmed(original) ||
        !visibleReply(original) ||
        !isWireThreadRelation(original.event, RelationType.Thread, thread.id, true))
    )
      return false;
    const uncovered = (finish: MatrixEvent) =>
      confirmed(finish) &&
      isWireThreadRelation(finish.event, RelationType.Replace, parent, true) &&
      hasOwnTerminalStreamMetadata(finish.getWireContent()) &&
      follows(finish.event, parent);
    if (uncovered(edit)) return true;
    // A newer same-sender checkpoint can replace the finish in the SDK buffer, not the count.
    const finish = getSyncedWireFinish(room, { event_id: parent, sender: edit.getSender() }, true);
    return !!finish && uncovered(finish);
  };
  const summaryActivity = (reply: MatrixEvent | null | undefined) =>
    !!reply &&
    (isUndecrypted(reply)
      ? reply.getRoomId() === room.roomId && confirmed(reply) && opaqueTail(reply.event, true)
      : placedActivity(reply));
  // Only a standard listing or an SDK-accepted reply can vouch for an opaque tail. A raw
  // merged unsigned entry or extension alone cannot do so.
  const rootLatest = isRecord(root) && isRecord(root.latest_event) ? root.latest_event : undefined;
  if (
    opaqueTail(listing?.latest_event, true) ||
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
    ) ||
    getBufferedThreadRelations(thread).some(displacedFinish)
  );
};
