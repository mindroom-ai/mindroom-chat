import type { MatrixEvent } from 'matrix-js-sdk';
import { eventBelongsToThread } from '../threads/threadUtils';
import {
  type CachedPaginationAnchor,
  compareCachedPaginationAnchors,
} from '../cache/eventCacheTokenUtils';

/**
 * Find the earliest reply in a thread's loaded events, using timestamp + event ID
 * as a stable tie-breaker (matching cache ordering). The thread root is excluded.
 */
export const findEarliestLoadedThreadReplyByCacheOrder = (
  events: MatrixEvent[],
  threadId: string
): MatrixEvent | undefined => {
  let earliest: MatrixEvent | undefined;
  let earliestAnchor: CachedPaginationAnchor | undefined;

  for (const mEvent of events) {
    const eventId = mEvent.getId();
    if (!eventId || eventId === threadId || !eventBelongsToThread(mEvent, threadId)) continue;
    const anchor = { eventId, ts: mEvent.getTs() ?? 0 };
    if (!earliestAnchor || compareCachedPaginationAnchors(anchor, earliestAnchor) < 0) {
      earliest = mEvent;
      earliestAnchor = anchor;
    }
  }

  return earliest;
};
