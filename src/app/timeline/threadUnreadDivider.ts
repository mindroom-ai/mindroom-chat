import { useLayoutEffect, useMemo } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { getThreadReplyEventsForRoot } from '../event-store/threads/threadUtils';
import { getFinishingEdit } from '../event-store/threads/streamFinish';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import {
  captureThreadReceipts,
  exactThreadReceiptState,
  isAfterThreadReceipt,
} from '../matrix/receiptReadTs';
import { useViewScopedState } from './roomTimelineViewScope';

const confirmed = (event: MatrixEvent) => !event.status && isConfirmedMatrixEventId(event.getId());

export const useThreadUnreadDivider = (options: {
  viewKey: string;
  room: Room;
  threadId: string;
  thread: Thread | null;
  viewerId: string | undefined;
  hasTail: boolean;
  hasOlder: boolean;
  ownEvents: readonly MatrixEvent[];
  revision: string;
  isHidden: (event: MatrixEvent) => boolean;
}) => {
  const { viewKey, room, threadId, thread, viewerId, hasTail, hasOlder } = options;
  const { ownEvents, revision, isHidden } = options;
  const [opening] = useViewScopedState(viewKey, () => {
    if (!viewerId) return undefined;
    // Admit the known tail even if the homeserver's clock is ahead of the client.
    const throughTs = Math.max(
      Date.now() - 1,
      thread?.replyToEvent?.getTs() ?? 0,
      ownEvents.findLast(confirmed)?.getTs() ?? 0
    );
    const receipts = captureThreadReceipts(room, viewerId, threadId, thread, ownEvents);
    return {
      receipts,
      throughTs,
      room,
      viewerId,
      threadId,
      finishes: new Map<string, MatrixEvent>(),
    };
  });
  const evidence = useMemo(() => {
    void revision; // Receipt targets and finishing edits can hydrate without replacing the rows.
    if (!opening) return undefined;
    const { room, viewerId, threadId, throughTs, receipts } = opening;
    const boundary = exactThreadReceiptState(room, viewerId, threadId, {
      thread,
      knownEvents: ownEvents,
      captured: receipts,
      includeUnresolvedUnthreaded: false,
    });
    const replies = getThreadReplyEventsForRoot(ownEvents, threadId);
    const ts = boundary.readUpToTs ?? -Infinity;
    // A partial window can only place the divider if its contiguous tail reaches the receipt.
    const covered =
      hasTail &&
      replies.length > 0 &&
      !receipts.threaded.some((id) => !boundary.readPositions.has(id)) &&
      !receipts.unthreaded.some(({ eventId }) => !boundary.readPositions.has(eventId)) &&
      (!hasOlder || replies.some((row) => confirmed(row) && row.getTs() <= ts));
    const finishes = new Map(opening.finishes);
    let id: string | undefined;
    // The SDK can hold finishing evidence even while the initial render holds its rows.
    const rows = ownEvents.length
      ? replies
      : getThreadReplyEventsForRoot(thread?.events ?? [], threadId);
    for (const row of rows) {
      const key = row.getId();
      if (
        !key ||
        !confirmed(row) ||
        row.getTs() > throughTs ||
        row.getSender() === viewerId ||
        !isUnreadWorthyReply(row, room)
      )
        continue;
      const finish = getFinishingEdit(row, thread ?? undefined, {
        throughTs,
        held: finishes.get(key),
      });
      if (finish) finishes.set(key, finish);
      else finishes.delete(key);
      if (covered && !id && !isHidden(row) && isAfterThreadReceipt(boundary, row, finish)) id = key;
    }
    return { id, finishes };
  }, [opening, thread, hasTail, hasOlder, ownEvents, revision, isHidden]);
  useLayoutEffect(() => {
    // Keep opening finishes after the SDK replaces or evicts their edit, not the divider row ID.
    if (opening && evidence) opening.finishes = evidence.finishes;
  }, [opening, evidence]);
  return evidence?.id;
};
