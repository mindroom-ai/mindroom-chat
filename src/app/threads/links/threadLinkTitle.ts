import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { getBundledThreadPreviews } from '../../event-store/threads/threadBundledPreviews';
import { replaceMatrixUserIdsWithDisplayNames } from '../../event-store/threads/threadMessagePreview';
import { resolveThreadSummaryInfo } from '../../event-store/threads/threadPresentation';
import { dateTimeFormat } from '../../lib/time';
import type { ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';

/** Link labels use the thread title, never an excerpt from its messages. */
export function getThreadLinkTitle(
  room: Room,
  root: MatrixEvent | undefined,
  thread: Thread | null,
  preferredSummaryInfo: ThreadSummaryInfo | undefined
) {
  const summary = resolveThreadSummaryInfo({
    room,
    thread,
    bundledPreviews: getBundledThreadPreviews(room, root),
    preferredSummaryInfo,
  });
  return summary?.summaryText
    ? replaceMatrixUserIdsWithDisplayNames(room, summary.summaryText)
    : undefined;
}

export function getThreadLinkDetail(room: Room, language: string, ts?: number) {
  if (ts === undefined || !(Math.abs(ts) <= 8.64e15)) return room.name;
  const time = dateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'medium' }).format(ts);
  return `${room.name} · ${time}`;
}
