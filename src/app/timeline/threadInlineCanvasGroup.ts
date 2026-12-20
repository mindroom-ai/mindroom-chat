import { RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { inSameDay } from '../lib/time';
import { ACTIVE_STREAM_STATUSES, readOwnStreamStatus } from '../matrix/protocol/aiRun';
import { readCanvasNoticeTitle } from '../matrix/protocol/chatUiProtocol';
import { getLongTextMxcUri } from '../matrix/protocol/longText';
import { reactionOrEditEvent } from '../matrix/room';
import { shouldShowSteeredSeam } from '../messages/agent-run/steeredSeamVisibility';
import {
  isFramedInlineCanvas,
  readInlineCanvasAction,
} from '../messages/canvas/inlineCanvasPresentation';
import { continuesGroup, genuineReplyEventId } from './timelineRowFold';
import type { ThreadAuthorContinuation } from './timelineRowFold';

// The backend sends live reply progress as a notice to suppress push notifications.
const isLiveReplyNotice = (content: Record<string, unknown>): boolean =>
  content.msgtype === 'm.notice' &&
  ACTIVE_STREAM_STATUSES.has(readOwnStreamStatus(content) ?? '') &&
  !readCanvasNoticeTitle(content);

/** The inline page extends its answer's author group, without taking over either row. */
export const threadInlineCanvasGroup =
  (o: {
    events: readonly MatrixEvent[];
    room: Room;
    threadId: string;
    viewerId: string;
    openCanvasId?: string;
    heldFraming?: ReadonlyMap<MatrixEvent, boolean>;
    hiddenCanvasIds?: ReadonlySet<string>;
    loadOlderAt?: number;
    getContent: (event: MatrixEvent) => Record<string, unknown>;
    isSeparate: (event: MatrixEvent) => boolean;
  }): ThreadAuthorContinuation =>
  (index, notice) => {
    const before = o.events[index - 1];
    if (
      !before ||
      (!reactionOrEditEvent(before) && !o.hiddenCanvasIds?.has(before.getId() ?? '')) ||
      notice.getOriginalContent().msgtype !== 'm.notice'
    )
      return false;
    const answered = genuineReplyEventId(notice);
    if (!isConfirmedMatrixEventId(answered) || answered.length === 1) return false;
    const action = readInlineCanvasAction(notice, o.viewerId, o.room);
    if (
      !action ||
      action.threadId !== o.threadId ||
      action.eventId === o.openCanvasId ||
      (o.heldFraming?.get(notice) ?? isFramedInlineCanvas(action.canvas)) ||
      !readCanvasNoticeTitle(o.getContent(notice)) ||
      o.isSeparate(notice)
    )
      return false;

    // Look past rowless relation traffic and suppressed Canvases, even if unmounted.
    for (let i = index - 1; i >= 0; i -= 1) {
      const previous = o.events[i];
      if (!previous?.getId() || i === o.loadOlderAt || !inSameDay(previous.getTs(), notice.getTs()))
        return false;
      if (reactionOrEditEvent(previous) || o.hiddenCanvasIds?.has(previous.getId() ?? '')) continue;
      const relation = previous.getRelation();
      if (
        previous.getType() !== 'm.room.message' ||
        isRowlessTimelineEvent(previous) ||
        previous.isRedacted() ||
        previous.getRoomId() !== o.room.roomId ||
        relation?.rel_type !== RelationType.Thread ||
        relation.event_id !== o.threadId ||
        genuineReplyEventId(previous) !== answered ||
        !continuesGroup(previous, notice)
      )
        return false;
      const content = o.getContent(previous);
      const original = previous.getOriginalContent();
      const startedAsReply = original.msgtype === 'm.text' || isLiveReplyNotice(original);
      // A long-text edit can store the same prose in a file.
      const isProse =
        content.msgtype === 'm.text' ||
        (startedAsReply && isLiveReplyNotice(content)) ||
        (startedAsReply && content.msgtype === 'm.file' && !!getLongTextMxcUri(content));
      return isProse && !shouldShowSteeredSeam(content) && !o.isSeparate(previous);
    }
    return false;
  };
