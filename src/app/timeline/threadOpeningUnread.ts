import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { collectThreadReceiptEvents, getFinishingEdit } from '../event-store/threads/streamFinish';
import { hasLoadedEveryThreadReply } from '../event-store/threads/threadUtils';
import { isAfterThreadReceipt, loadedThreadOpeningReceiptState } from '../matrix/receiptReadTs';
import { getEditedEvent } from '../matrix/room';
import { isFirstDecryptionPending } from './message-rendering/useDecryptionRepaint';

type OpeningUnread = { kind: 'unread'; eventId: string } | { kind: 'unclear' | 'none' };

/** Find the first unread reply in the loaded window, in display order. */
export const findThreadOpeningUnread = ({
  room,
  thread,
  threadId,
  viewerId,
  events,
  historyStartsAtRoot,
  hasRow,
}: {
  room: Room;
  thread: Thread | null;
  threadId: string;
  viewerId: string;
  events: MatrixEvent[];
  historyStartsAtRoot: boolean;
  hasRow: (event: MatrixEvent, id: string) => boolean;
}): OpeningUnread => {
  // A first SDK page alone can have holes that only the session can prove are filled.
  if (
    !historyStartsAtRoot &&
    (!hasLoadedEveryThreadReply(thread) || !hasLoadedEveryThreadReply(thread, events))
  )
    return { kind: 'unclear' };
  const replies = events.flatMap((event) => {
    const id = event.getId();
    if (!id || event.status || event.threadRootId !== threadId || !isUnreadWorthyReply(event, room))
      return [];
    return [{ id, event, finish: getFinishingEdit(event, thread ?? undefined) }];
  });
  const targets = collectThreadReceiptEvents(
    replies.map((reply) => ({
      ...reply,
      edit: getEditedEvent(reply.id, reply.event, thread?.timelineSet),
    }))
  );
  for (const event of events) {
    const id = event.getId();
    if (id && !targets.has(id)) targets.set(id, event);
  }
  const state = loadedThreadOpeningReceiptState(room, viewerId, threadId, thread, targets);
  if (state?.readUpToTs === undefined) return { kind: 'unclear' };
  for (const { id, event, finish } of replies) {
    if (event.getSender() === viewerId) continue;
    if (!isAfterThreadReceipt(state, event, finish)) {
      const activity = finish ?? event;
      // A timestamp tie does not prove which of two different messages the receipt covers.
      if (activity.getTs() === state.readUpToTs && !state.readPositions.has(activity.getId()))
        return { kind: 'unclear' };
      continue;
    }
    if (isFirstDecryptionPending(event) || !hasRow(event, id)) return { kind: 'unclear' };
    return { kind: 'unread', eventId: id };
  }
  return { kind: 'none' };
};
