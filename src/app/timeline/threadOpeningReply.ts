import type { MatrixEvent, Thread } from 'matrix-js-sdk';
import { getUnreadThreadReply } from '../event-store/threads/roomThreadList';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';

/** Only the reply that makes the badge unread can change the opening position. */
export const getUnreadThreadOpeningRow = (
  thread: Thread | null | undefined,
  viewerId: string | undefined,
  scroller: HTMLElement,
  isHidden: (reply: MatrixEvent, id: string) => boolean,
  quiet?: { foldedRows: ReadonlyMap<string, number>; unreadMarker: HTMLElement | null }
): HTMLElement | null => {
  if (!thread || !viewerId) return null;
  const reply = getUnreadThreadReply(thread, viewerId);
  const id = reply?.getId();
  if (!reply || !id || isHidden(reply, id)) return null;
  // If the badge reply has no message row, use the projected boundary, not its later fold.
  if (quiet?.foldedRows.has(id)) {
    return scroller.contains(quiet.unreadMarker) ? quiet.unreadMarker : null;
  }
  return getEventElementById(scroller, id);
};
