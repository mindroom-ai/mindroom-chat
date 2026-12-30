import { useLayoutEffect, useState, type RefObject } from 'react';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import type { ThreadTargetCommands } from '../threads/open/threadSessionTypes';
import { readableScrollBounds } from '../ui/styles/threadHeaderInset';
import { getQuietFoldElement } from './roomTimelineScroll';
import { useViewScopedState } from './roomTimelineViewScope';
import type { ThreadUnreadAtOpen } from './threadUnreadAtOpen';

export const useThreadJumpToUnread = (options: {
  visit: string;
  threadId: string;
  bare: boolean;
  active: boolean;
  unread: ThreadUnreadAtOpen | undefined;
  unreadMarkerRef?: RefObject<HTMLDivElement | null>;
  scrollElement: HTMLElement | null;
  range: { startIndex: number; endIndex: number } | null;
  indexOf: (id: string) => number;
  loadOlder?: () => Promise<boolean>;
  queue: ThreadTargetCommands['queue'];
}) => {
  const { visit, unread, scrollElement, range } = options;
  const [marker] = useViewScopedState(visit, () => ({
    bare: options.bare,
    dismissed: false,
    jumping: false,
  }));
  const active = marker.bare && options.active;
  const [shown, setShown] = useState<typeof marker>();
  const latest = useLatestRef({ ...options, active, marker });
  const dismiss = () => {
    marker.dismissed = true;
    setShown(undefined);
  };
  const id = unread?.candidateId;
  const refresh = useLatestRef(() => {
    if (!active || !id || marker.dismissed || marker.jumping || !scrollElement?.clientHeight)
      return;
    const rowId = unread.dividerId ?? id;
    const row =
      (unread.dividerId && options.unreadMarkerRef?.current) ||
      (unread.quiet && getQuietFoldElement(scrollElement, rowId)) ||
      getEventElementById(scrollElement, rowId);
    const index = options.indexOf(rowId);
    const above = row
      ? row.getBoundingClientRect().top < readableScrollBounds(scrollElement).top - 1
      : range && index >= 0 && index < range.startIndex;
    // The oldest unread in a partial window does not prove the reader reached opening unread.
    if (unread.covered && !above && (row || (range && index > range.endIndex))) return dismiss();
    if (above && shown !== marker) setShown(marker);
  });
  useLayoutEffect(() => {
    if (!active || !scrollElement) return undefined;
    const onScroll = () => refresh.current();
    scrollElement.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollElement.removeEventListener('scroll', onScroll);
  }, [active, scrollElement, refresh]);
  useLayoutEffect(() => refresh.current());

  const jump = async () => {
    if (!active || !id || marker.dismissed || marker.jumping) return;
    const currentVisit = () =>
      latest.current.marker === marker && !marker.dismissed && scrollElement?.isConnected;
    marker.jumping = true;
    try {
      for (let pages = 0; pages < 5 && currentVisit(); pages += 1) {
        const { active, unread, loadOlder } = latest.current;
        if (!active || !unread?.candidateId || unread.covered) break;
        // eslint-disable-next-line no-await-in-loop
        if (!(await loadOlder?.())) break;
        // eslint-disable-next-line no-await-in-loop
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      const current = latest.current;
      const candidateId = current.unread?.candidateId;
      if (!currentVisit() || !current.active || !candidateId) return;
      current.queue({
        threadId: options.threadId,
        eventId: candidateId,
        ...(current.unread?.quiet && { preserveFold: true }),
        align: 'start',
        highlight: false,
        onScroll: (success) => {
          const opening = latest.current.unread;
          if (success && currentVisit() && opening?.candidateId === candidateId && opening.covered)
            dismiss();
        },
      });
    } finally {
      marker.jumping = false;
    }
  };
  return { shown: active && !!id && shown === marker && !marker.dismissed, dismiss, jump };
};
