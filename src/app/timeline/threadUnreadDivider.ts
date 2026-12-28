import { useLayoutEffect, useMemo } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { getThreadReplyEventsForRoot } from '../event-store/threads/threadUtils';
import { getFinishingEdit } from '../event-store/threads/streamFinish';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../matrix/receiptReadTs';
import { captureThreadReceipts, onStartupThreadReceipts } from '../matrix/threadReceiptSnapshot';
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
  replies: readonly MatrixEvent[];
  revision: string;
  isHidden: (event: MatrixEvent) => boolean;
  isClosedTurnRow?: (id: string) => boolean;
}) => {
  const { viewKey, room, threadId, thread, viewerId, hasTail, hasOlder } = options;
  const { ownEvents, replies, revision, isHidden, isClosedTurnRow } = options;
  const [opening, setOpening] = useViewScopedState(viewKey, () => {
    if (!viewerId) return undefined;
    const openedAt = Date.now();
    // Admit the known tail even if the homeserver's clock is ahead of the client.
    const throughTs = Math.max(
      openedAt - 1,
      thread?.replyToEvent?.getTs() ?? 0,
      ownEvents.findLast(confirmed)?.getTs() ?? 0
    );
    const receipts = captureThreadReceipts(room, viewerId, threadId, thread, ownEvents);
    return {
      receipts,
      visit: { room, viewerId, threadId, openedAt },
      throughTs,
      finishes: new Map<string, MatrixEvent>(),
    };
  });
  const evidence = useMemo(() => {
    void revision; // Receipt targets and finishing edits can hydrate without replacing the rows.
    if (!opening) return undefined;
    const { throughTs, receipts, visit } = opening;
    const { room, viewerId, threadId } = visit;
    const boundary = exactThreadReceiptState(room, viewerId, threadId, {
      thread,
      knownEvents: ownEvents,
      captured: receipts,
    });
    const ts = boundary.readUpToTs ?? -Infinity;
    // A partial window can only place the divider if its contiguous tail reaches the receipt.
    const covered =
      hasTail &&
      replies.length > 0 &&
      !receipts.threaded.some((id) => !boundary.readPositions.has(id)) &&
      (!hasOlder || replies.some((row) => confirmed(row) && row.getTs() <= ts));
    const finishes = new Map(opening.finishes);
    let id: string | undefined;
    let foldedUnread = false;
    // The SDK can hold finishing evidence even while the initial render holds its rows.
    const rows = replies.length
      ? replies
      : getThreadReplyEventsForRoot(thread?.events ?? [], threadId);
    for (const row of rows) {
      const key = row.getId();
      const atOpen = row.getTs() <= throughTs;
      if (
        !key ||
        !confirmed(row) ||
        (!atOpen && (id || !foldedUnread)) ||
        row.getSender() === viewerId ||
        !isUnreadWorthyReply(row, room)
      )
        continue;
      const finish = atOpen
        ? getFinishingEdit(row, thread ?? undefined, { throughTs, held: finishes.get(key) })
        : undefined;
      if (finish) finishes.set(key, finish);
      else finishes.delete(key);
      if (!covered || id || isHidden(row) || !isAfterThreadReceipt(boundary, row, finish)) continue;
      // Only a closed turn can hand an opening unread divider to a reply that arrived later.
      if (isClosedTurnRow?.(key)) foldedUnread = true;
      else id = key;
    }
    return { id, finishes };
  }, [opening, thread, hasTail, hasOlder, ownEvents, replies, revision, isHidden, isClosedTurnRow]);
  useLayoutEffect(() => {
    // Keep opening finishes after the SDK replaces or evicts their edit, not the divider row ID.
    if (opening && evidence) opening.finishes = evidence.finishes;
  }, [opening, evidence]);
  const visit = opening?.visit;
  useLayoutEffect(() => {
    if (!visit) return undefined;
    const { room, viewerId, threadId, openedAt } = visit;
    return onStartupThreadReceipts(room, viewerId, threadId, openedAt, (receipts) => {
      setOpening((current) => {
        if (current?.visit !== visit) return current;
        return {
          ...current,
          receipts: { ...receipts, readPositions: current.receipts.readPositions },
        };
      });
    });
  }, [visit, setOpening]);
  return evidence?.id;
};
