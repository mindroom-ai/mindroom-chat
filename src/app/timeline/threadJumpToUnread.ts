import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isReplyUnread, isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { compareThreadRenderOrder } from '../event-store/threads/threadRenderUtils';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import {
  exactThreadReceiptState,
  resolveThreadedReceiptPositions,
  threadedReceiptEventIds,
  type ThreadReceiptState,
} from '../matrix/receiptReadTs';
import type { ThreadTargetCommands } from '../threads/open/threadSessionTypes';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { useViewScopedState } from './roomTimelineViewScope';

export const snapshotUnreadBoundary = (
  { room, threadId, thread }: { room: Room; threadId: string; thread: Thread | null | undefined },
  viewerId: string
) => {
  const boundary = exactThreadReceiptState(room, viewerId, threadId, { thread });
  const unresolved = [...threadedReceiptEventIds(room, viewerId, threadId, thread)].filter(
    (id) => !boundary.readPositions.has(id)
  );
  return { boundary, unresolved };
};

const confirmed = (event: MatrixEvent) => !event.status && isConfirmedMatrixEventId(event.getId());

const isUnreadCandidate = (
  row: MatrixEvent,
  thread: Thread,
  viewerId: string,
  isHidden: (event: MatrixEvent) => boolean
) =>
  row.threadRootId === thread.id &&
  confirmed(row) &&
  row.getSender() !== viewerId &&
  isUnreadWorthyReply(row, thread.room) &&
  !isHidden(row);

export const findFirstThreadUnread = (
  rows: readonly MatrixEvent[],
  thread: Thread,
  viewerId: string,
  boundary: ThreadReceiptState,
  isHidden: (event: MatrixEvent) => boolean
) =>
  rows.find(
    (row) =>
      isUnreadCandidate(row, thread, viewerId, isHidden) &&
      isReplyUnread(thread, viewerId, row, boundary)
  );

export const useThreadUnreadVisit = (options: {
  viewKey: string;
  room: Room;
  threadId: string;
  thread: Thread | null | undefined;
  viewerId: string | undefined;
  enabled: boolean;
  hasContiguousTail: boolean;
  replies: readonly MatrixEvent[];
  revision: number;
  isHidden: (event: MatrixEvent) => boolean;
  hasOlder: boolean;
  isEditRepairPending: (event: MatrixEvent) => boolean;
}) => {
  const {
    viewKey,
    room,
    threadId,
    thread,
    viewerId,
    enabled,
    hasContiguousTail,
    replies,
    revision,
    isHidden,
    hasOlder,
    isEditRepairPending,
  } = options;
  const [opening] = useViewScopedState(viewKey, () => {
    if (!enabled || !viewerId) return undefined;
    const loaded = replies.findLast(confirmed);
    const preview = thread?.replyToEvent;
    const newest =
      preview &&
      confirmed(preview) &&
      preview.threadRootId === threadId &&
      (!loaded || compareThreadRenderOrder(loaded, preview) < 0)
        ? preview
        : loaded;
    return { ...snapshotUnreadBoundary(options, viewerId), newest };
  });
  const boundary = useMemo(() => {
    void revision; // Paging or edit repair can supply proof for a captured target.
    if (!opening || !viewerId) return undefined;
    if (!opening.unresolved.length) return opening.boundary;
    const positions = [
      ...resolveThreadedReceiptPositions(room, viewerId, threadId, opening.unresolved, thread),
    ];
    if (positions.length < opening.unresolved.length) return undefined;
    const readPositions = new Map([...opening.boundary.readPositions, ...positions]);
    return { readPositions, readUpToTs: Math.max(...readPositions.values()) };
  }, [opening, revision, room, thread, threadId, viewerId]);
  const { unreadId, covered } = useMemo(() => {
    void revision; // Finishing edits can arrive without changing the reply array.
    const ts = boundary?.readUpToTs;
    return {
      unreadId:
        boundary && thread && viewerId
          ? (findFirstThreadUnread(replies, thread, viewerId, boundary, isHidden)?.getId() ?? '')
          : '',
      covered: !hasOlder || (ts !== undefined && replies.some((row) => row.getTs() <= ts)),
    };
  }, [boundary, thread, viewerId, replies, revision, isHidden, hasOlder]);
  // Retain the known opening tail, or take it from the first complete tail if no seed was held.
  // Older pages and historical edits may resolve the anchor; new replies may not create one.
  const [held, setHeld] = useViewScopedState<{
    newest: MatrixEvent | null | undefined;
    id: string | undefined;
  }>(viewKey, () => ({ newest: opening?.newest, id: undefined }));
  const newest =
    held.newest === undefined && hasContiguousTail && opening
      ? (replies.findLast(confirmed) ?? null)
      : held.newest;
  let resolvedId = held.id;
  if (resolvedId === undefined && boundary && thread && viewerId && hasContiguousTail && covered) {
    const openingReplies = newest
      ? replies.filter((row) => compareThreadRenderOrder(row, newest) <= 0)
      : [];
    const first = findFirstThreadUnread(openingReplies, thread, viewerId, boundary, isHidden);
    const earlier = first ? openingReplies.slice(0, openingReplies.indexOf(first)) : openingReplies;
    if (
      !earlier.some(
        (row) => isUnreadCandidate(row, thread, viewerId, isHidden) && isEditRepairPending(row)
      )
    ) {
      resolvedId = first?.getId() ?? ''; // An empty ID is a confirmed absence.
    }
  }
  useLayoutEffect(() => {
    if (held.newest !== newest || held.id !== resolvedId) setHeld({ newest, id: resolvedId });
  }, [held, newest, resolvedId, setHeld]);
  return { unreadId, covered, dividerId: resolvedId || undefined };
};

export const useThreadJumpToUnread = (options: {
  visit: string;
  threadId: string;
  bare: boolean;
  ready: boolean;
  findOpen: boolean;
  unread: ReturnType<typeof useThreadUnreadVisit>;
  scrollElement: HTMLElement | null;
  range: { startIndex: number; endIndex: number } | null;
  indexOf: (id: string) => number;
  loadOlder: () => Promise<boolean>;
  targets: ThreadTargetCommands;
}) => {
  const { visit, threadId, bare, scrollElement, range, ready, findOpen, unread } = options;
  const [marker] = useViewScopedState(visit, () =>
    bare ? { unreadId: '', covered: false, dismissed: false, jumping: false } : undefined
  );
  const [shown, setShown] = useState<typeof marker>();
  const latest = useLatestRef({ ...options, marker });
  const dismiss = useCallback(() => {
    if (marker) marker.dismissed = true;
    if (shown) setShown(undefined);
  }, [marker, shown]);
  const refresh = useLatestRef(() => {
    if (!marker?.unreadId || marker.dismissed || marker.jumping || !scrollElement?.clientHeight)
      return;
    const row = getEventElementById(scrollElement, marker.unreadId);
    const index = options.indexOf(marker.unreadId);
    const above = row
      ? row.getBoundingClientRect().top < readableScrollBounds(scrollElement).top - 1
      : range && index < range.startIndex;
    // An uncovered candidate is only the earliest unread in the loaded window.
    if (!findOpen && marker.covered && !above && (row || (range && index > range.endIndex)))
      return dismiss();
    if (above && shown !== marker) setShown(marker);
  });
  useLayoutEffect(() => {
    if (!marker || !scrollElement) return undefined;
    const onScroll = () => refresh.current();
    scrollElement.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', onScroll);
  }, [marker, scrollElement, refresh]);
  useLayoutEffect(() => {
    if (!marker || marker.dismissed || !ready) return;
    marker.covered = unread.covered;
    marker.unreadId = unread.unreadId;
    if (!marker.unreadId && !marker.jumping) return dismiss();
  }, [marker, ready, unread.covered, unread.unreadId, dismiss]);
  useLayoutEffect(() => refresh.current());

  const jump = async () => {
    if (!marker || marker.dismissed || marker.jumping) return;
    marker.jumping = true;
    const currentVisit = () =>
      latest.current.marker === marker && !marker.dismissed && scrollElement?.isConnected;
    try {
      for (let pages = 0; pages < 5 && currentVisit() && !marker.covered; pages += 1) {
        // eslint-disable-next-line no-await-in-loop
        if (!(await latest.current.loadOlder())) break;
        // eslint-disable-next-line no-await-in-loop
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      const id = currentVisit() && marker.unreadId;
      if (!id) return;
      latest.current.targets.queue({
        threadId,
        eventId: id,
        align: 'start',
        highlight: false,
        onScroll: (success) => success && marker.covered && currentVisit() && dismiss(),
      });
    } finally {
      marker.jumping = false;
    }
  };
  return { shown: !!marker && shown === marker && !findOpen, dismiss, jump };
};
