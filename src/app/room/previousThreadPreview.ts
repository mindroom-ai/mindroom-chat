import type { TFunction } from 'i18next';
import type { MatrixClient } from 'matrix-js-sdk';
import {
  getThreadPrimarySummaryText,
  resolveThreadPrimaryPresentation,
} from '../event-store/threads/threadPresentation';
import type { PreviousThreadFrame } from '../routes/roomNavigateState';
import * as css from './previousThreadPreview.css';

export const fillPreviousThreadPreview = (
  backdrop: HTMLElement,
  mx: MatrixClient,
  { roomId, threadId }: PreviousThreadFrame,
  t: TFunction
) => {
  const room = mx.getRoom(roomId);
  const thread = room?.getThread(threadId);
  const title = backdrop.ownerDocument.createElement('div');
  title.className = css.Header;
  title.dir = 'auto';
  const rootEvent = thread?.rootEvent ?? room?.findEventById(threadId);
  const presentation =
    room && resolveThreadPrimaryPresentation({ room, thread, threadRootId: threadId, rootEvent });
  title.textContent =
    (presentation && getThreadPrimarySummaryText(presentation, t)) ||
    t('mindroomUi.recent-threads.summary.thread');
  backdrop.setAttribute('data-thread-swipe-preview', '');
  backdrop.inert = true;
  backdrop.append(title);
  for (const width of ['72%', '48%', '64%']) {
    const row = backdrop.ownerDocument.createElement('div');
    row.className = css.Row;
    row.style.inlineSize = width;
    backdrop.append(row);
  }
};
