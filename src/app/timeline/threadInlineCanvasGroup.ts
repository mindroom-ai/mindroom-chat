import { RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { inSameDay } from '../lib/time';
import { readCanvasNoticeTitle } from '../matrix/protocol/chatUiProtocol';
import { getLongTextMxcUri } from '../matrix/protocol/longText';
import { reactionOrEditEvent } from '../matrix/room';
import { shouldShowSteeredSeam } from '../messages/agent-run/steeredSeamVisibility';
import {
  isFramedInlineCanvas,
  readInlineCanvasAction,
} from '../messages/canvas/inlineCanvasPresentation';
import { continuesGroup, genuineReplyEventId } from './timelineRowFold';

export type ThreadAuthorContinuation = (index: number, event: MatrixEvent) => boolean;

/** The inline page extends its answer's author group, without taking over either row. */
export const threadInlineCanvasGroup =
  (o: {
    events: readonly MatrixEvent[];
    room: Room;
    threadId: string;
    viewerId: string;
    openCanvasId?: string;
    heldFraming?: ReadonlyMap<MatrixEvent, boolean>;
    loadOlderAt?: number;
    getContent: (event: MatrixEvent) => Record<string, unknown>;
    isSeparate: (event: MatrixEvent) => boolean;
  }): ThreadAuthorContinuation =>
  (index, notice) => {
    const before = o.events[index - 1];
    if (
      !before ||
      !reactionOrEditEvent(before) ||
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

    // Inspect only the intervening metadata and its immediate predecessor, even if unmounted.
    for (let i = index - 1; i >= 0; i -= 1) {
      const previous = o.events[i];
      if (!previous?.getId() || i === o.loadOlderAt || !inSameDay(previous.getTs(), notice.getTs()))
        return false;
      if (reactionOrEditEvent(previous)) continue;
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
      // A long-text edit can store the same prose in a file.
      const isProse =
        content.msgtype === 'm.text' ||
        (content.msgtype === 'm.file' &&
          previous.getOriginalContent().msgtype === 'm.text' &&
          !!getLongTextMxcUri(content));
      return isProse && !shouldShowSteeredSeam(content) && !o.isSeparate(previous);
    }
    return false;
  };
