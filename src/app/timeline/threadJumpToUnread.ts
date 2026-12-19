import { useLayoutEffect, useState } from 'react';
import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import {
  getUnreadThreadReply,
  isReplyUnread,
  isUnreadWorthyReply,
} from '../event-store/threads/roomThreadList';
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

type IsHidden = (event: MatrixEvent) => boolean;

export const findThreadUnreadBeforeLanding = (
  rows: readonly MatrixEvent[],
  thread: Thread,
  viewerId: string,
  boundary: ThreadReceiptState,
  landing: string,
  isHidden: IsHidden
) => {
  const end = rows.findIndex((row) => row.getId() === landing);
  return rows.find(
    (row, index) =>
      index < end &&
      row.threadRootId === thread.id &&
      isUnreadWorthyReply(row, thread.room) &&
      !isHidden(row) &&
      isReplyUnread(thread, viewerId, row, boundary)
  );
};

export const useThreadJumpToUnread = (options: {
  visit: string;
  room: Room;
  threadId: string;
  thread: Thread | null | undefined;
  viewerId: string | undefined;
  bare: boolean;
  ready: boolean;
  findOpen: boolean;
  rows: readonly MatrixEvent[];
  isHidden: IsHidden;
  scrollElement: HTMLElement | null;
  range: { startIndex: number; endIndex: number } | null;
  indexOf: (id: string) => number;
  hasOlder: boolean;
  loadOlder: () => Promise<boolean>;
  openFold: (id: string) => void;
  targets: ThreadTargetCommands;
}) => {
  const { visit, room, threadId, thread, viewerId, bare, scrollElement, range } = options;
  const [marker] = useViewScopedState(visit, () => {
    if (!bare || !viewerId) return undefined;
    const boundary = exactThreadReceiptState(room, viewerId, threadId, { thread });
    // An unproven threaded target is not evidence of either read or unread history.
    const targets = threadedReceiptEventIds(room, viewerId, threadId, thread);
    if ([...targets].some((id) => !boundary.readPositions.has(id))) return undefined;
    return { boundary, landing: '', dismissed: false, jumping: false };
  });
  const [shown, setShown] = useState<typeof marker>();
  const latest = useLatestRef({ ...options, marker });
  const dismiss = () => {
    if (marker) marker.dismissed = true;
    if (shown) setShown(undefined);
  };
  const first = ({ rows, thread: loaded, isHidden }: typeof options) => {
    if (!marker?.landing || !loaded || !viewerId) return undefined;
    const { boundary, landing } = marker;
    return findThreadUnreadBeforeLanding(
      rows,
      loaded,
      viewerId,
      boundary,
      landing,
      isHidden
    )?.getId();
  };
  const refresh = useLatestRef(() => {
    if (!marker || marker.dismissed) return;
    if (options.findOpen) return dismiss();
    if (!options.ready || !thread || !viewerId || !scrollElement?.clientHeight || marker.jumping)
      return;
    marker.landing ||=
      getUnreadThreadReply(thread, viewerId, undefined, undefined, marker.boundary)?.getId() ?? '';
    if (!marker.landing) return dismiss();
    const id = first(options);
    if (!id) return shown && setShown(undefined);
    const row = getEventElementById(scrollElement, id);
    const index = options.indexOf(id);
    const above = row
      ? row.getBoundingClientRect().top < readableScrollBounds(scrollElement).top - 1
      : range && index < range.startIndex;
    if (!above && (row || (range && index > range.endIndex))) return dismiss();
    if (above && shown !== marker) setShown(marker);
  });
  useLayoutEffect(() => {
    if (!marker || !scrollElement) return undefined;
    const onScroll = () => refresh.current();
    scrollElement.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', onScroll);
  }, [marker, scrollElement, refresh]);
  useLayoutEffect(() => refresh.current());

  const jump = async () => {
    if (!marker || marker.dismissed || marker.jumping) return;
    marker.jumping = true;
    const currentVisit = () =>
      latest.current.marker === marker && !marker.dismissed && scrollElement?.isConnected;
    const { readPositions, readUpToTs } = marker.boundary;
    const receiptId = [...readPositions].find(
      ([id, ts]) => id !== threadId && ts === readUpToTs
    )?.[0];
    try {
      for (let pages = 0; pages < 5 && currentVisit() && latest.current.hasOlder; pages += 1) {
        if (receiptId && latest.current.rows.some((row) => row.getId() === receiptId)) break;
        // eslint-disable-next-line no-await-in-loop
        if (!(await latest.current.loadOlder())) break;
        // eslint-disable-next-line no-await-in-loop
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      const id = currentVisit() && first(latest.current);
      if (!id) return;
      latest.current.openFold(id);
      latest.current.targets.queue({
        threadId,
        eventId: id,
        align: 'start',
        highlight: false,
        onScroll: (success) => success && currentVisit() && dismiss(),
      });
    } finally {
      marker.jumping = false;
    }
  };
  return { shown: !!marker && shown === marker && !options.findOpen, dismiss, jump };
};
