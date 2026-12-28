import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isReplyUnread, isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import {
  exactThreadReceiptState,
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
  // An unproven threaded target is not evidence of either read or unread history.
  const targets = [...threadedReceiptEventIds(room, viewerId, threadId, thread)];
  return targets.some((id) => !boundary.readPositions.has(id)) ? undefined : boundary;
};

export const findFirstThreadUnread = (
  rows: readonly MatrixEvent[],
  thread: Thread,
  viewerId: string,
  boundary: ThreadReceiptState,
  isHidden: (event: MatrixEvent) => boolean
) =>
  rows.find(
    (row) =>
      row.threadRootId === thread.id &&
      isConfirmedMatrixEventId(row.getId()) &&
      isUnreadWorthyReply(row, thread.room) &&
      !isHidden(row) &&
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
}) => {
  const { viewKey, thread, viewerId, enabled, hasContiguousTail, replies, revision, isHidden } =
    options;
  const [boundary] = useViewScopedState(viewKey, () =>
    enabled && viewerId ? snapshotUnreadBoundary(options, viewerId) : undefined
  );
  const { hasOlder } = options;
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
  // A covered opening with no unread reply resolves to the empty ID, not a future live reply.
  const [heldId, setHeldId] = useViewScopedState<string | undefined>(viewKey, () => undefined);
  const resolvedId =
    heldId ?? (boundary && thread && hasContiguousTail && covered ? unreadId : undefined);
  useLayoutEffect(() => {
    if (heldId === undefined && resolvedId !== undefined) setHeldId(resolvedId);
  }, [heldId, resolvedId, setHeldId]);
  return {
    unreadId,
    covered,
    dividerId: resolvedId || undefined,
    awaitingDivider: !!boundary && resolvedId === undefined && covered,
  };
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
