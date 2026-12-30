import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RoomEvent, type EventTimelineSet, type MatrixEvent, type Thread } from 'matrix-js-sdk';
import { useAtomValue } from 'jotai';
import { getThreadReadState, isThreadFinishRead } from '../event-store/threads/roomThreadList';
import {
  collectThreadReceiptEvents,
  getFinishingEdit,
  getThreadReplyActivityTs,
} from '../event-store/threads/streamFinish';
import { isVisibleThreadReplyEvent } from '../event-store/threads/threadUtils';
import { isEventStreaming } from '../event-store/threads/useThreadStreamingState';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useDocumentFocusChange } from '../lib/hooks/useDocumentFocusChange';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { useConversationOutOfSightAtom } from '../navigation/conversationView';
import { getAiRunInfo, readOwnStreamStatus } from '../matrix/protocol/aiRun';
import { onReceiptProofHydrated } from '../matrix/receiptReadTs';
import { getEditedEvent, getEventReactions } from '../matrix/room';
import { receiptThreadIds } from '../threads/overview/threadOverviewRefreshCounter';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { foldedRowAnchor, rowIndexOfLoaded } from './membershipFolds';
import type { ThreadSilentRunProjection } from './useThreadSilentRuns';
import { useViewScopedState } from './roomTimelineViewScope';
import type { ThreadTurnFoldView } from './threadTurnFolds';
import type { TimelineListLedger } from './TimelineViewport';
import { useReaderSees } from './useReaderSees';
import { readVirtualizerHoldOffset } from './virtualizerPort';

type Candidate = {
  replyId: string;
  senderId: string;
  anchorId: string;
  index: number;
  ts: number;
} & (
  | { kind: 'streaming' }
  | {
      kind: 'finished' | 'stopped' | 'failed';
      finish: MatrixEvent;
      finishId: string;
      canNotify: boolean;
    }
);

export type ThreadReplyAboveStatus = Candidate['kind'];

type CandidateOptions = {
  events: readonly MatrixEvent[];
  threadId: string;
  thread?: Thread;
  timelineSet: EventTimelineSet;
  indexOffset: number;
  isHidden: (event: MatrixEvent) => boolean;
  folds: ThreadTurnFoldView;
  quietProjection?: ThreadSilentRunProjection;
  /** The agents that report a run in this thread now, as its card reads them (`useRoomActiveRuns`). */
  runningAgents: ReadonlySet<string>;
};

/** Finishes to check for visibility, and streams with a later visible row, newest first. */
export const threadReplyAboveCandidates = ({
  events,
  threadId,
  thread,
  timelineSet,
  indexOffset,
  isHidden,
  folds,
  quietProjection,
  runningAgents,
}: CandidateOptions): Candidate[] => {
  const anchors = new Map<string, number>();
  // A reply whose agent stopped mid-run says it streams for good: a run writes the newest such reply.
  const awaited = new Set(runningAgents);
  const candidates: Candidate[] = [];
  const source = quietProjection?.unfoldedEvents ?? events;
  let newestBelow = -Infinity;
  for (let index = source.length - 1; index >= 0; index -= 1) {
    const event = source[index]!;
    const id = event.getId();
    if (!id || event.isRedacted() || isRowlessTimelineEvent(event) || isHidden(event)) continue;
    const quietAnchor = foldedRowAnchor(quietProjection, id);
    const rowIndex = quietProjection
      ? (quietProjection.foldedRows.get(id) ?? rowIndexOfLoaded(quietProjection, index))
      : index;
    const anchorId = folds.closedAnchorById.get(id);
    const breakRow = anchorId === id ? folds.breaks.get(id)?.row : undefined;
    if (anchorId === id) anchors.set(id, rowIndex + indexOffset);
    const senderId = event.getSender();
    if (senderId && id !== threadId && event.threadRootId === threadId) {
      const base = {
        replyId: id,
        senderId,
        index: rowIndex + indexOffset,
        ts: event.getTs(),
        anchorId: quietAnchor ?? id,
      };
      const finish = getFinishingEdit(event, thread);
      const finishId = finish?.getId();
      if (finish && finishId) {
        const content = finish.getContent();
        const status = readOwnStreamStatus(content) ?? getAiRunInfo(content)?.status?.toLowerCase();
        const kind =
          status === 'error' || status === 'failed'
            ? 'failed'
            : status === 'cancelled' || status === 'interrupted' || status === 'stopped'
              ? 'stopped'
              : 'finished';
        candidates.push({
          ...base,
          kind,
          finish,
          finishId,
          ts: getThreadReplyActivityTs(event, finish),
          canNotify: newestBelow !== -Infinity && finish.getTs() > newestBelow,
        });
      } else if (
        !finish &&
        awaited.has(senderId) &&
        isEventStreaming(event, getEventReactions(timelineSet, id), timelineSet)
      ) {
        awaited.delete(senderId);
        if (newestBelow !== -Infinity) candidates.push({ ...base, kind: 'streaming' });
      }
    }
    if (breakRow) {
      newestBelow = Math.max(newestBelow, breakRow.lastTs);
    } else if (!anchorId && (!quietAnchor || quietAnchor === id)) {
      newestBelow = Math.max(newestBelow, event.getTs());
    }
  }
  // A closed turn's break stands in for its replies; the jump pins the reply and opens its turn.
  for (const candidate of candidates) {
    const anchorId = folds.closedAnchorById.get(candidate.replyId);
    const index = anchorId === undefined ? undefined : anchors.get(anchorId);
    if (index !== undefined) Object.assign(candidate, { anchorId, index });
  }
  return candidates.sort((a, b) => b.ts - a.ts);
};

export const useThreadReplyAbove = ({
  viewKey,
  enabled,
  viewerId,
  scrollElement,
  list,
  events,
  threadId,
  thread,
  timelineSet,
  indexOffset,
  isHidden,
  folds,
  quietProjection,
  runningAgents,
  displayOnlyEvent,
  canReadFinish,
  onVisibleFinish,
}: CandidateOptions & {
  viewKey: string;
  enabled: boolean;
  viewerId?: string;
  scrollElement: HTMLDivElement | null;
  list: TimelineListLedger;
  /** A displayed row that is not part of the thread's readable history. */
  displayOnlyEvent?: MatrixEvent;
  /** Whether this position permits receipts based on partial visibility. */
  canReadFinish?: () => boolean;
  onVisibleFinish: (finish: MatrixEvent) => void;
}) => {
  const room = thread?.room;
  const eventRoom = room ?? timelineSet.room ?? undefined;
  const readerSees = useReaderSees();
  const outOfSight = useAtomValue(useConversationOutOfSightAtom());
  const [{ viewed, dismissed, sent }] = useViewScopedState(viewKey, () => ({
    viewed: new Set<string>(),
    dismissed: new Set<string>(),
    sent: new Set<string>(),
  }));
  const [shown, setShown] = useState<Candidate>();
  const previous = useRef<string>(undefined);
  const candidates = useMemo(
    () =>
      enabled
        ? threadReplyAboveCandidates({
            events,
            threadId,
            thread,
            timelineSet,
            indexOffset,
            isHidden,
            folds,
            quietProjection,
            runningAgents,
          })
        : [],
    [
      enabled,
      events,
      threadId,
      thread,
      timelineSet,
      indexOffset,
      isHidden,
      folds,
      quietProjection,
      runningAgents,
    ]
  );
  const source = quietProjection?.unfoldedEvents ?? events;
  const { receiptEvents, finishByReply } = useMemo(() => {
    const byReply = new Map<string, MatrixEvent>();
    for (const candidate of candidates) {
      if (candidate.kind !== 'streaming') byReply.set(candidate.replyId, candidate.finish);
    }
    const known =
      thread && byReply.size
        ? source
            .filter(
              (event) =>
                event !== displayOnlyEvent &&
                event.threadRootId === threadId &&
                isVisibleThreadReplyEvent(event, eventRoom)
            )
            .map((event) => ({
              event,
              edit: getEditedEvent(event.getId()!, event, thread.timelineSet),
              finish: byReply.get(event.getId()!) ?? getFinishingEdit(event, thread),
            }))
        : [];
    return { receiptEvents: collectThreadReceiptEvents(known), finishByReply: byReply };
  }, [candidates, displayOnlyEvent, eventRoom, source, thread, threadId]);
  const foldAnchorFor = (id: string) =>
    foldedRowAnchor(quietProjection, id) ?? folds.closedAnchorById.get(id);
  const refresh = () => {
    const allowFinishRead = canReadFinish?.() ?? true;
    const inner = list.ledger.virtualInnerRef.current;
    let next: Candidate | undefined;
    if (scrollElement?.clientHeight && inner && candidates.length) {
      const { top, bottom } = readableScrollBounds(scrollElement);
      const origin =
        inner.getBoundingClientRect().top - readVirtualizerHoldOffset(list.virtualizer);
      const { elementsCache, measurementsCache } = list.virtualizer;
      const mountedTile = (id: string) => {
        const tile = elementsCache.get(id);
        return tile?.isConnected && inner.contains(tile) ? tile : undefined;
      };
      const replyBounds = (id: string, tile?: Element) =>
        (foldAnchorFor(id) ? tile : getEventElementById(tile, id))?.getBoundingClientRect();
      const isVisible = (row: DOMRect | undefined) =>
        !!row && row.bottom > row.top && row.bottom > top && row.top < bottom;
      const state =
        thread && receiptEvents.size
          ? getThreadReadState(thread, viewerId, undefined, receiptEvents)
          : undefined;
      const hasUnseenReplyBelow = (candidate: Extract<Candidate, { finish: MatrixEvent }>) => {
        // A receipt on a finish also reads any intervening replies that precede that edit.
        // Don't advance the receipt over one the reader hasn't seen, even if its row is mounted.
        const row = candidate.index - indexOffset;
        const start = quietProjection?.loadedStarts?.[row] ?? row;
        for (let index = start + 1; index < source.length; index += 1) {
          const event = source[index]!;
          const id = event.getId();
          if (
            !id ||
            event === displayOnlyEvent ||
            event.threadRootId !== threadId ||
            event.getSender() === viewerId ||
            event.getTs() > candidate.finish.getTs() ||
            !isVisibleThreadReplyEvent(event, eventRoom) ||
            isHidden(event)
          )
            continue;
          const finish = finishByReply.get(id);
          const unreadReply =
            event.getTs() > (state?.readUpToTs ?? -Infinity) && !state?.readPositions.has(id);
          const unreadFinish =
            finish &&
            finish.getTs() <= candidate.finish.getTs() &&
            (!thread || !viewerId || !isThreadFinishRead(thread, viewerId, finish, state));
          if (!unreadReply && !unreadFinish) continue;
          const tile = mountedTile(foldAnchorFor(id) ?? id);
          if (!isVisible(replyBounds(id, tile) ?? tile?.getBoundingClientRect())) return true;
        }
        return false;
      };
      const reading = !outOfSight && readerSees();
      let finishToRead: Extract<Candidate, { finish: MatrixEvent }> | undefined;
      for (const candidate of candidates) {
        const mounted = mountedTile(candidate.anchorId);
        const row = replyBounds(candidate.replyId, mounted);
        if (candidate.kind !== 'streaming') {
          const { finish, finishId } = candidate;
          const visible = isVisible(row);
          const viewedBefore = viewed.has(finishId);
          if (!visible && !viewedBefore && !candidate.canNotify) continue;
          if (thread && viewerId && isThreadFinishRead(thread, viewerId, finish, state)) continue;
          if (reading && visible) viewed.add(finishId);
          if (
            reading &&
            allowFinishRead &&
            !finishToRead &&
            (visible || viewedBefore) &&
            !sent.has(finishId) &&
            candidate.replyId !== displayOnlyEvent?.getId() &&
            viewerId !== candidate.senderId &&
            !hasUnseenReplyBelow(candidate)
          )
            finishToRead = candidate;
          if (visible || viewedBefore || dismissed.has(finishId)) continue;
        }
        const item = measurementsCache[candidate.index];
        const end =
          row?.bottom ??
          mounted?.getBoundingClientRect().bottom ??
          (item?.key === candidate.anchorId ? origin + item.end : Infinity);
        if (end <= top) next ??= candidate;
      }
      // The SDK can emit Receipt without accepting its local echo. Record dispatch before sending.
      if (finishToRead) {
        sent.add(finishToRead.finishId);
        onVisibleFinish(finishToRead.finish);
      }
    }
    const key = next && (next.kind === 'streaming' ? `active:${next.replyId}` : next.finishId);
    if (key !== previous.current) {
      previous.current = key;
      setShown(next);
    }
  };
  const refreshRef = useLatestRef(refresh);
  const watchScroll = candidates.length > 0 || !!canReadFinish;
  // The virtual window may not re-render for small scrolls, but the readable edge still moves.
  useLayoutEffect(() => {
    if (!scrollElement || !watchScroll) return undefined;
    const onScroll = () => refreshRef.current();
    scrollElement.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', onScroll);
  }, [scrollElement, watchScroll, refreshRef]);
  useLayoutEffect(() => {
    if (!room || !viewerId) return undefined;
    const onReceipt = (receipt: MatrixEvent) => {
      const ids = receiptThreadIds(receipt, viewerId);
      if (!ids || ids.includes(threadId)) refreshRef.current();
    };
    room.on(RoomEvent.Receipt, onReceipt);
    const stopReceiptProof =
      room.client &&
      onReceiptProofHydrated(room.client, (roomId) => {
        if (roomId === room.roomId) refreshRef.current();
      });
    return () => {
      room.removeListener(RoomEvent.Receipt, onReceipt);
      stopReceiptProof?.();
    };
  }, [room, threadId, viewerId, refreshRef]);
  useLayoutEffect(refresh);
  useDocumentFocusChange(
    useCallback(
      (inFocus) => {
        if (inFocus) refreshRef.current();
      },
      [refreshRef]
    )
  );

  return {
    shown,
    clear: () => {
      if (shown && shown.kind !== 'streaming') {
        dismissed.add(shown.finishId);
        refresh();
      }
    },
  };
};
