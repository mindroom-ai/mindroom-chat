import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { collectThreadReceiptEvents, getFinishingEdit } from '../event-store/threads/streamFinish';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { isMainTimelineMessageUnread } from '../matrix/mainTimelineRead';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../matrix/receiptReadTs';
import { getEditedEvent } from '../matrix/room';

export type ThreadOpeningChoice = 'latest' | 'gap' | { eventId: string; incomplete: boolean };

/** Evaluate once, before the visit can send a receipt. These are connected/renderable history
 * candidates, not detached permalink previews or the latest reply used by list badges. */
export const resolveThreadOpening = ({
  room,
  thread,
  threadId,
  viewerId,
  events,
  complete,
  tailComplete,
  visibleRow,
}: {
  room: Room;
  thread: Thread | null;
  threadId: string;
  viewerId: string;
  events: readonly MatrixEvent[];
  complete: boolean;
  tailComplete: boolean;
  visibleRow: (id: string, event: MatrixEvent) => string | undefined;
}): ThreadOpeningChoice => {
  const replies = events.flatMap((event) => {
    const id = event.getId();
    if (!id || event.status || !isUnreadWorthyReply(event, room) || event.threadRootId !== threadId)
      return [];
    return [
      {
        event,
        edit: getEditedEvent(id, event, thread?.timelineSet),
        finish: getFinishingEdit(event, thread ?? undefined),
      },
    ];
  });
  let unresolved = false;
  const evidence = exactThreadReceiptState(room, viewerId, threadId, {
    thread,
    knownTargets: collectThreadReceiptEvents(replies),
    includeUnresolvedUnthreaded: false,
    onUnresolved: () => {
      unresolved = true;
    },
  });
  const incomplete = !complete || unresolved;
  const root = events.find((event) => event.getId() === threadId);
  if (root && !isRowlessTimelineEvent(root) && isMainTimelineMessageUnread(room, root, viewerId)) {
    const eventId = visibleRow(threadId, root);
    if (eventId) return { eventId, incomplete };
  }
  if (!unresolved) {
    for (const { event, finish } of replies) {
      if (event.getSender() === viewerId || !isAfterThreadReceipt(evidence, event, finish))
        continue;
      const eventId = visibleRow(event.getId()!, event);
      if (eventId) return { eventId, incomplete };
    }
  }
  // A verified receipt covering the connected tail can establish that Latest is already read
  // even if much older replies haven't been paged into this window.
  const tail = replies.at(-1);
  const tailAlreadyRead =
    tailComplete && !unresolved && tail && !isAfterThreadReceipt(evidence, tail.event, tail.finish);
  return !incomplete || tailAlreadyRead ? 'latest' : 'gap';
};
