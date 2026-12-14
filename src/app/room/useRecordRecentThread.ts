import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import {
  bumpRecentThread,
  rekeyRecentThread,
  updateRecentThreadSummary,
} from '../event-store/threads/recentThreads';
import { resolveRecentThreadSummaryText } from '../event-store/threads/recentThreadSummaryUtils';
import { findThreadRoom, isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import type { ThreadSummaryInfo } from '../matrix/protocol/threadSummary';

export function useRecordRecentThread(
  room: Room,
  routedThreadId: string | undefined,
  threadId: string | undefined,
  summaryInfo: ThreadSummaryInfo | undefined
) {
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const { roomId } = room;
  const rootEvent = threadId
    ? (room.getThread(threadId)?.rootEvent ?? room.findEventById(threadId))
    : undefined;
  const opened = useRef<{ roomId: string; threadId: string }>(undefined);

  useEffect(() => {
    // An address that pairs the room with another room's thread leaves no entry.
    if (
      !isConfirmedMatrixEventId(threadId) ||
      (findThreadRoom(mx.getRooms(), threadId)?.roomId ?? roomId) !== roomId
    ) {
      opened.current = undefined;
      return;
    }

    const summary = resolveRecentThreadSummaryText({
      room,
      threadRootId: threadId,
      rootEvent,
      summaryInfo,
      t,
    });
    const previous = opened.current?.roomId === roomId ? opened.current.threadId : undefined;
    opened.current = { roomId, threadId };
    if (previous !== threadId) {
      if (previous && previous === routedThreadId) {
        // The same permalink has resolved to its root, not opened another thread.
        rekeyRecentThread(roomId, previous, threadId);
      } else {
        bumpRecentThread(roomId, threadId, undefined, summary);
        return;
      }
    }
    if (summary) updateRecentThreadSummary(roomId, threadId, summary);
  }, [mx, room, roomId, rootEvent, routedThreadId, summaryInfo, t, threadId]);
}
