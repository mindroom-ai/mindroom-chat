import type { MatrixEvent, Thread } from 'matrix-js-sdk';
import { getUnreadThreadReply } from '../event-store/threads/roomThreadList';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { foldedRowAnchor, type RoomRowProjection } from './membershipFolds';
import { getQuietFoldElement } from './roomTimelineScroll';

/** Only the reply that makes the badge unread can change the opening position. */
export const getUnreadThreadOpeningRow = (
  thread: Thread | null | undefined,
  viewerId: string | undefined,
  scroller: HTMLElement,
  isHidden: (reply: MatrixEvent, id: string) => boolean,
  quiet?: { projection: RoomRowProjection; unreadMarker: HTMLElement | null; partial: boolean }
): HTMLElement | null => {
  if (!thread || !viewerId) return null;
  const reply = getUnreadThreadReply(thread, viewerId);
  const id = reply?.getId();
  if (!reply || !id || isHidden(reply, id)) return null;
  const anchor = foldedRowAnchor(quiet?.projection, id);
  if (quiet && anchor) {
    // A covered boundary owns placement even when its divider is not mounted.
    if (scroller.contains(quiet.unreadMarker)) return quiet.unreadMarker;
    return quiet.partial ? getQuietFoldElement(scroller, anchor) : null;
  }
  return getEventElementById(scroller, id);
};
