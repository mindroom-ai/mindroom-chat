import { useCallback, useLayoutEffect, useState } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isReplyUnread, isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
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
      isUnreadWorthyReply(row, thread.room) &&
      !isHidden(row) &&
      isReplyUnread(thread, viewerId, row, boundary)
  );

export const useThreadJumpToUnread = (options: {
  visit: string;
  room: Room;
  threadId: string;
  thread: Thread | null | undefined;
  viewerId: string | undefined;
  bare: boolean;
  ready: boolean;
  findOpen: boolean;
  replies: readonly MatrixEvent[];
  revision: number;
  isHidden: (event: MatrixEvent) => boolean;
  scrollElement: HTMLElement | null;
  range: { startIndex: number; endIndex: number } | null;
  indexOf: (id: string) => number;
  hasOlder: boolean;
  loadOlder: () => Promise<boolean>;
  openFold: (id: string) => void;
  targets: ThreadTargetCommands;
}) => {
  const { visit, threadId, thread, viewerId, bare, scrollElement, range } = options;
  const { replies, isHidden, hasOlder, ready, findOpen, revision } = options;
  const [marker] = useViewScopedState(visit, () => {
    const boundary = bare && viewerId ? snapshotUnreadBoundary(options, viewerId) : undefined;
    return boundary && { boundary, unreadId: '', covered: false, dismissed: false, jumping: false };
  });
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
    if (!marker || marker.dismissed || !ready || !thread || !viewerId) return;
    const ts = marker.boundary.readUpToTs;
    marker.covered = !hasOlder || (ts !== undefined && replies.some((row) => row.getTs() <= ts));
    const reply = findFirstThreadUnread(replies, thread, viewerId, marker.boundary, isHidden);
    marker.unreadId = reply?.getId() ?? '';
    if (!marker.unreadId && !marker.jumping) return dismiss();
  }, [marker, ready, thread, viewerId, replies, isHidden, hasOlder, dismiss, revision]);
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
      latest.current.openFold(id);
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
