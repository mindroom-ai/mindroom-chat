import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { collectThreadReceiptEvents, getFinishingEdit } from '../event-store/threads/streamFinish';
import { isVisibleThreadReplyEvent } from '../event-store/threads/threadUtils';
import { isMainTimelineMessageUnread } from '../matrix/mainTimelineRead';
import {
  acceptedMainReceiptState,
  exactThreadReceiptState,
  isAfterThreadReceipt,
} from '../matrix/receiptReadTs';
import { getEditedEvent } from '../matrix/room';
import { threadOpeningReceiptTarget } from '../notifications/readReceipts';
import { isFirstDecryptionPending } from './message-rendering/useDecryptionRepaint';

export type ThreadOpeningSnapshot = {
  eventId?: string;
  receipt?: { events: readonly MatrixEvent[]; target: MatrixEvent | undefined };
};

/** This is a receipt range, not the set of tiles the virtualizer happens to mount. */
export const hasPendingThreadRead = (
  events: readonly MatrixEvent[],
  room: Room,
  threadId: string,
  target?: MatrixEvent
): boolean => {
  const end =
    target &&
    events.findIndex(
      (event) => event.getId() === target.getId() || event.getId() === target.relationEventId
    );
  return events.some(
    (event, index) =>
      isFirstDecryptionPending(event) &&
      (event.getId() === threadId ||
        (event.threadRootId === threadId &&
          isVisibleThreadReplyEvent(event, room) &&
          (!target || (end !== undefined && index <= end) || event.getTs() <= target.getTs())))
  );
};

/** Freeze placement and receipt eligibility from one connected visit window. */
export const selectThreadOpening = ({
  room,
  thread,
  threadId,
  viewerId,
  events,
  historyStartsAtRoot,
  visibleRow,
}: {
  room: Room;
  thread: Thread | null;
  threadId: string;
  viewerId: string;
  events: readonly MatrixEvent[];
  historyStartsAtRoot: boolean;
  visibleRow: (event: MatrixEvent) => string | undefined;
}): ThreadOpeningSnapshot | undefined => {
  const root = events.find((event) => event.getId() === threadId);
  const main = root && acceptedMainReceiptState(room, viewerId, events);
  const rootUnread =
    root && isMainTimelineMessageUnread(room, root, viewerId, main?.readUpToTs ?? -Infinity);
  const readableRow = (event: MatrixEvent) =>
    isFirstDecryptionPending(event) ? undefined : visibleRow(event);
  const rootRow = rootUnread && readableRow(root);
  if (rootRow && main?.unresolved) return undefined;

  const replies = events.flatMap((event) => {
    const id = event.getId();
    if (!id || event.status || event.threadRootId !== threadId || !isUnreadWorthyReply(event, room))
      return [];
    return [
      {
        event,
        edit: getEditedEvent(id, event, thread?.timelineSet),
        finish: getFinishingEdit(event, thread ?? undefined),
      },
    ];
  });
  const state = exactThreadReceiptState(room, viewerId, threadId, {
    thread,
    knownEvents: events,
    knownTargets: collectThreadReceiptEvents(replies),
    evidence: 'accepted',
  });
  let eventId = rootRow || undefined;
  if (!eventId) {
    // A receipt inside the loaded window can establish the boundary without older pages.
    if (!historyStartsAtRoot && !replies.some(({ event }) => !isAfterThreadReceipt(state, event)))
      return undefined;
    for (const { event, finish } of replies) {
      if (event.getSender() === viewerId || !isAfterThreadReceipt(state, event, finish)) continue;
      eventId = readableRow(event);
      if (eventId) {
        if (state.unresolved) return undefined;
        break;
      }
    }
  }
  const target = threadOpeningReceiptTarget(room, threadId, events);
  const readTarget =
    target &&
    !state.readPositions.has(target.getId()) &&
    target.getTs() >= (state.readUpToTs ?? -Infinity)
      ? target
      : undefined;
  const receipt =
    !(rootUnread && main?.unresolved) &&
    (!readTarget || !state.unresolved) &&
    !hasPendingThreadRead(events, room, threadId, target)
      ? { events, target: readTarget }
      : undefined;
  return { ...(eventId ? { eventId } : {}), ...(receipt ? { receipt } : {}) };
};
