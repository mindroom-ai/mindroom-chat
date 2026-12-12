import type { MatrixEvent } from 'matrix-js-sdk';
import { getThreadCursorAnchor } from '../../event-store/cache/eventRepository';
import { findEarliestLoadedThreadReplyByCacheOrder } from '../../event-store/timeline/threadPaginationUtils';

export const getEarliestLoadedReplyAnchor = (events: MatrixEvent[], threadId: string) =>
  getThreadCursorAnchor(findEarliestLoadedThreadReplyByCacheOrder(events, threadId)?.event);
