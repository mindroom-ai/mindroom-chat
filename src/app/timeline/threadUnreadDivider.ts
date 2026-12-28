import { useMemo } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { getThreadReplyEventsForRoot } from '../event-store/threads/threadUtils';
import { getFinishingEdit } from '../event-store/threads/streamFinish';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import {
  exactThreadReceiptState,
  isAfterThreadReceipt,
  threadedReceiptEventIds,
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
    const boundary = exactThreadReceiptState(room, viewerId, threadId, { thread });
    const unresolved = [...threadedReceiptEventIds(room, viewerId, threadId, thread)].filter(
      (id) => !boundary.readPositions.has(id)
    );
    // Admit the known tail even if the homeserver's clock is ahead of the client.
    const throughTs = Math.max(
      Date.now() - 1,
      thread?.replyToEvent?.getTs() ?? 0,
      ownEvents.findLast(confirmed)?.getTs() ?? 0
    );
    return { ...boundary, unresolved, throughTs, room, viewerId, threadId };
  });
  return useMemo(() => {
    void revision; // Receipt targets and finishing edits can hydrate without replacing the rows.
    if (!opening || !hasTail) return undefined;
    const { room, viewerId, threadId, throughTs, unresolved } = opening;
    const boundary = unresolved.length
      ? exactThreadReceiptState(room, viewerId, threadId, {
          thread,
          knownEvents: ownEvents,
          captured: opening,
        })
      : opening;
    if (unresolved.some((id) => !boundary.readPositions.has(id))) return undefined;
    // A partial window can only place the divider if its contiguous tail reaches the receipt.
    const replies = getThreadReplyEventsForRoot(ownEvents, threadId);
    const ts = boundary.readUpToTs ?? -Infinity;
    if (hasOlder && !replies.some((row) => confirmed(row) && row.getTs() <= ts)) return undefined;
    const afterOpen = (event: MatrixEvent) => event.getTs() > throughTs;
    return replies
      .find((row) => {
        if (
          !confirmed(row) ||
          afterOpen(row) ||
          row.getSender() === viewerId ||
          !isUnreadWorthyReply(row, room) ||
          isHidden(row)
        )
          return false;
        const finish = getFinishingEdit(row, thread ?? undefined);
        // A live finish cannot create a divider, but its original reply may already qualify.
        return isAfterThreadReceipt(
          boundary,
          row,
          finish && afterOpen(finish) ? undefined : finish
        );
      })
      ?.getId();
  }, [opening, thread, hasTail, hasOlder, ownEvents, revision, isHidden]);
};
