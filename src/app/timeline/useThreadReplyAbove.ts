import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { EventTimelineSet, MatrixEvent, Thread } from 'matrix-js-sdk';
import {
  getFinishingEdit,
  getThreadReplyActivityTs,
  threadReceiptNamesEvent,
} from '../event-store/threads/streamFinish';
import { isEventStreaming } from '../event-store/threads/useThreadStreamingState';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { getAiRunInfo, readOwnStreamStatus } from '../matrix/protocol/aiRun';
import { getEventReactions } from '../matrix/room';
import { readScrollPadding } from '../ui/styles/threadHeaderInset';
import { useViewScopedState } from './roomTimelineViewScope';
import type { ThreadTurnFoldView } from './threadTurnFolds';
import type { TimelineListLedger } from './TimelineViewport';

type Candidate = {
  replyId: string;
  senderId: string;
  anchorId: string;
  index: number;
  ts: number;
} & ({ kind: 'streaming' } | { kind: 'finished' | 'stopped' | 'failed'; finishId: string });

export type ThreadReplyAboveStatus = Candidate['kind'];

type CandidateOptions = {
  events: readonly MatrixEvent[];
  threadId: string;
  thread?: Thread;
  timelineSet: EventTimelineSet;
  indexOffset: number;
  isHidden: (event: MatrixEvent) => boolean;
  folds: ThreadTurnFoldView;
};

/** Replies with a later visible row, ranked by activity (newest first). */
export const threadReplyAboveCandidates = ({
  events,
  threadId,
  thread,
  timelineSet,
  indexOffset,
  isHidden,
  folds,
}: CandidateOptions): Candidate[] => {
  const anchors = new Map<string, number>();
  const candidates: Candidate[] = [];
  let newestBelow = -Infinity;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    const id = event.getId();
    if (!id || event.isRedacted() || isRowlessTimelineEvent(event) || isHidden(event)) continue;
    const fold = folds.breaks.get(id);
    if (fold && !fold.open) anchors.set(id, index + indexOffset);
    const senderId = event.getSender();
    if (
      newestBelow !== -Infinity &&
      senderId &&
      id !== threadId &&
      event.threadRootId === threadId
    ) {
      const base = {
        replyId: id,
        senderId,
        index: index + indexOffset,
        ts: event.getTs(),
        anchorId: id,
      };
      const finish = getFinishingEdit(event, thread);
      const finishId = finish?.getId();
      if (finish && finishId && finish.getTs() > newestBelow) {
        const content = finish.getContent();
        const status = readOwnStreamStatus(content) ?? getAiRunInfo(content)?.status?.toLowerCase();
        const kind =
          status === 'error' || status === 'failed'
            ? 'failed'
            : status === 'cancelled' || status === 'interrupted' || status === 'stopped'
              ? 'stopped'
              : 'finished';
        candidates.push({ ...base, kind, finishId, ts: getThreadReplyActivityTs(event, finish) });
      } else if (
        !finish &&
        isEventStreaming(event, getEventReactions(timelineSet, id), timelineSet)
      ) {
        candidates.push({ ...base, kind: 'streaming' });
      }
    }
    if (!folds.hiddenIds.has(id) && fold?.open !== false) {
      newestBelow = Math.max(newestBelow, event.getTs());
    }
  }
  // A closed turn's break stands in for its replies; the jump pins the reply and opens its turn.
  for (const [id, index] of anchors) {
    const hiddenIds = folds.breaks.get(id)!.fold.hiddenIds;
    for (const candidate of candidates) {
      if (hiddenIds.includes(candidate.replyId)) Object.assign(candidate, { anchorId: id, index });
    }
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
}: CandidateOptions & {
  viewKey: string;
  enabled: boolean;
  viewerId?: string;
  scrollElement: HTMLDivElement | null;
  list: TimelineListLedger;
}) => {
  const [seen] = useViewScopedState(viewKey, () => new Set<string>());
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
          })
        : [],
    [enabled, events, threadId, thread, timelineSet, indexOffset, isHidden, folds]
  );
  const refresh = () => {
    const inner = list.ledger.virtualInnerRef.current;
    let next: Candidate | undefined;
    if (scrollElement?.clientHeight && inner && candidates.length) {
      const view = scrollElement.getBoundingClientRect();
      const padding = readScrollPadding(scrollElement);
      const top = view.top + padding.top;
      const bottom = view.bottom - padding.bottom;
      const origin = inner.getBoundingClientRect().top;
      const { elementsCache, measurementsCache } = list.virtualizer;
      for (const candidate of candidates) {
        const finishId = candidate.kind === 'streaming' ? undefined : candidate.finishId;
        if (finishId && thread && viewerId && threadReceiptNamesEvent(thread, viewerId, finishId)) {
          seen.add(finishId);
        }
        if (finishId && seen.has(finishId)) continue;
        const tile = elementsCache.get(candidate.anchorId);
        const mounted = tile?.isConnected && inner.contains(tile) ? tile : undefined;
        const row = getEventElementById(mounted, candidate.replyId)?.getBoundingClientRect();
        if (finishId && row && row.bottom > top && row.top < bottom) {
          seen.add(finishId);
          continue;
        }
        const item = measurementsCache[candidate.index];
        const end =
          row?.bottom ??
          mounted?.getBoundingClientRect().bottom ??
          (item?.key === candidate.anchorId ? origin + item.end : Infinity);
        if (end <= top) next ??= candidate;
      }
    }
    const key = next && (next.kind === 'streaming' ? `active:${next.replyId}` : next.finishId);
    if (key !== previous.current) {
      previous.current = key;
      setShown(next);
    }
  };
  const refreshRef = useLatestRef(refresh);
  // The virtual window may not re-render for small scrolls, but the readable edge still moves.
  useLayoutEffect(() => {
    if (!scrollElement || !candidates.length) return undefined;
    const onScroll = () => refreshRef.current();
    scrollElement.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', onScroll);
  }, [scrollElement, candidates.length, refreshRef]);
  useLayoutEffect(refresh);

  return {
    shown,
    clear: () => {
      if (shown && shown.kind !== 'streaming') {
        seen.add(shown.finishId);
        refresh();
      }
    },
  };
};
