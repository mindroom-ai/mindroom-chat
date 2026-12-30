import { useLayoutEffect, useMemo } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { getThreadReplyEventsForRoot } from '../event-store/threads/threadUtils';
import { getFinishingEdit } from '../event-store/threads/streamFinish';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { hasLoadedFirstThreadPage } from '../event-store/sdk/threadBootstrapSdk';
import { getThreadTimelineEvents } from '../event-store/timeline/linkedTimelines';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../matrix/receiptReadTs';
import { captureThreadReceipts } from '../matrix/threadReceiptSnapshot';
import { foldedRowAnchor } from './membershipFolds';
import type { ThreadSilentRunProjection } from './useThreadSilentRuns';
import { useViewScopedState } from './roomTimelineViewScope';
import { closedTurnRow, type ThreadTurnFoldView } from './threadTurnFolds';

const confirmed = (event: MatrixEvent) => !event.status && isConfirmedMatrixEventId(event.getId());

export type ThreadUnreadAtOpen = {
  candidateId: string | undefined;
  covered: boolean;
  /** The row drawing the divider if the actual unread reply is folded. */
  dividerId?: string;
  /** A quiet tile stands in for this unread event without revealing it. */
  quiet?: boolean;
};

type OpeningUnreadEvidence = {
  covered: boolean;
  candidates: ReadonlyMap<string, { row: MatrixEvent; atOpen: boolean }>;
  splitGroupBefore: (previousId: string, id: string) => boolean;
};

export const projectThreadUnreadAtOpen = (
  evidence: OpeningUnreadEvidence | undefined,
  isHidden: (event: MatrixEvent, id: string) => boolean,
  folds?: ThreadTurnFoldView,
  quiet?: { projection: ThreadSilentRunProjection; rowIndexes: ReadonlyMap<string, number> }
): ThreadUnreadAtOpen | undefined => {
  if (!evidence) return undefined;
  const { candidates, covered } = evidence;
  let foldedUnread = false;
  let first: ThreadUnreadAtOpen | undefined;
  let firstIndex = Infinity;
  let firstAtOpen = false;
  for (const [id, { row, atOpen }] of candidates) {
    if (!atOpen && (!foldedUnread || firstAtOpen)) continue;
    if (isHidden(row, id)) continue;
    const anchor = foldedRowAnchor(quiet?.projection, id);
    const quietDivider = anchor && quiet?.projection.view.breaks.get(anchor)?.row?.unread;
    const closed = quietDivider ? undefined : closedTurnRow(folds, id);
    if (closed && !closed.row?.unread) {
      // Only a closed ordinary turn can hand opening unread off to a later arrival.
      foldedUnread = true;
      continue;
    }
    const dividerId = quietDivider ? anchor : closed?.anchorId;
    const candidate = dividerId
      ? { candidateId: id, covered, dividerId, ...(quietDivider && { quiet: true }) }
      : { candidateId: id, covered };
    if (!quiet) return candidate;
    // An absorbed prompt can move past a reply that still has its own visible row.
    const index = quiet.rowIndexes.get(dividerId ?? id) ?? Infinity;
    if (!first || (atOpen && !firstAtOpen) || index < firstIndex) {
      first = candidate;
      firstIndex = index;
      firstAtOpen = atOpen;
    }
  }
  return first ?? { candidateId: undefined, covered };
};

/** One opening receipt boundary for both the divider and Jump, even as receipts advance. */
export const useThreadUnreadAtOpen = (options: {
  viewKey: string;
  room: Room;
  threadId: string;
  thread: Thread | null;
  viewerId: string | undefined;
  tail: boolean | 'sdk';
  hasOlder: boolean;
  ownEvents: readonly MatrixEvent[];
  replies: readonly MatrixEvent[];
  revision: string;
}): OpeningUnreadEvidence | undefined => {
  const { viewKey, room, threadId, thread, viewerId, tail, hasOlder } = options;
  const { ownEvents, replies, revision } = options;
  const [opening, setOpening] = useViewScopedState(viewKey, () => {
    if (!viewerId) return undefined;
    const openedAt = Date.now();
    // Admit the known tail even if the homeserver's clock is ahead of the client.
    const throughTs = Math.max(
      openedAt - 1,
      thread?.replyToEvent?.getTs() ?? 0,
      ownEvents.findLast(confirmed)?.getTs() ?? 0
    );
    const { receipts, subscribe } = captureThreadReceipts(
      room,
      viewerId,
      threadId,
      thread,
      ownEvents,
      openedAt
    );
    return {
      receipts,
      visit: { room, viewerId, threadId, subscribe },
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
    const canResolve =
      tail && replies.length > 0 && receipts.threaded.every((id) => boundary.readPositions.has(id));
    const liveIds =
      tail === 'sdk' &&
      new Set(
        (thread && hasLoadedFirstThreadPage(thread) ? getThreadTimelineEvents(thread) : []).map(
          (event) => event.getId()
        )
      );
    let covered = !liveIds && !hasOlder;
    const candidates = new Map<string, { row: MatrixEvent; atOpen: boolean }>();
    const finishes = new Map(opening.finishes);
    // While the initial render holds the rows, the SDK may already have finishing evidence.
    const rows = replies.length
      ? replies
      : getThreadReplyEventsForRoot(thread?.events ?? [], threadId);
    for (const row of rows) {
      const id = row.getId();
      if (!id || !confirmed(row)) continue;
      const ts = row.getTs();
      // A partial window proves coverage once its contiguous tail reaches the receipt.
      const inSlice = !liveIds || liveIds.has(id);
      covered ||= inSlice && ts <= (boundary.readUpToTs ?? -Infinity);
      const atOpen = ts <= throughTs;
      if (!atOpen && !candidates.size) continue;
      if (row.getSender() === viewerId || !isUnreadWorthyReply(row, room)) continue;
      const finish = atOpen
        ? getFinishingEdit(row, thread ?? undefined, { throughTs, held: finishes.get(id) })
        : undefined;
      if (finish) finishes.set(id, finish);
      else finishes.delete(id);
      if (inSlice && canResolve && isAfterThreadReceipt(boundary, row, finish))
        candidates.set(id, { row, atOpen });
    }
    return {
      candidates,
      covered: canResolve && covered,
      // Split between members, not at a pinned row that would also break the unread group.
      splitGroupBefore: (previousId: string, id: string) =>
        candidates.has(id) && !candidates.has(previousId),
      finishes,
    };
  }, [opening, thread, tail, hasOlder, ownEvents, replies, revision]);
  useLayoutEffect(() => {
    // Keep opening finishes after the SDK replaces or evicts their edit, not the divider row ID.
    if (opening && evidence) opening.finishes = evidence.finishes;
  }, [opening, evidence]);
  const visit = opening?.visit;
  useLayoutEffect(() => {
    return visit?.subscribe((receipts) => {
      setOpening((current) =>
        current?.visit === visit ? { ...current, receipts: receipts ?? current.receipts } : current
      );
    });
  }, [visit, setOpening]);
  return evidence;
};
