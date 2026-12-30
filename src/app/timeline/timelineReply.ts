import type { MatrixEvent } from 'matrix-js-sdk';
import { captionShowsHiddenPaste } from '../messages/pasteAttachments';
import type { TimelineMessageData } from './message-rendering/types';
import { displayedReplyTarget, genuineReplyEventId } from './timelineRowFold';
import { closedTurnRow, type ThreadTurnFoldView } from './threadTurnFolds';

export type TimelineReply = { eventId: string; localTarget?: MatrixEvent };

export type TimelineReplyPolicy = Partial<
  Pick<
    TimelineMessageData,
    | 'threadEventMap'
    | 'isScheduledPromptRow'
    | 'voiceTranscripts'
    | 'pasteAttachments'
    | 'attachmentSends'
    | 'workflowRunShelves'
    | 'pluginGroups'
    | 'isHiddenByPluginId'
  >
>;

type ScheduledReplyPlacement = {
  turnFolds?: ThreadTurnFoldView;
  getRow: (event: MatrixEvent) => { skipsContext: boolean };
};

/** Reads only the genuine target; adjacency uses its displayed row, but quotes keep its ID. */
export const projectTimelineReply = (
  event: MatrixEvent,
  replyAboveId?: string,
  p?: TimelineReplyPolicy,
  scheduledPlacement?: ScheduledReplyPlacement
): TimelineReply | null => {
  const eventId = event.getType() === 'm.sticker' ? undefined : genuineReplyEventId(event);
  if (eventId === undefined) return null;
  // A shelf stands for several receipts, not the individual reply target.
  if (p?.workflowRunShelves?.byAnchor.has(eventId) || p?.pluginGroups?.byAnchor.has(eventId))
    return { eventId };
  if (
    p?.isHiddenByPluginId?.(eventId) ||
    p?.voiceTranscripts?.hiddenEventIds.has(eventId) ||
    captionShowsHiddenPaste(p?.pasteAttachments, event.getId() ?? '', eventId)
  )
    return null;
  const target = scheduledPlacement && p?.threadEventMap?.get(eventId);
  const scheduled = target && p?.isScheduledPromptRow?.(target) ? target : undefined;
  // A closed scheduled run still represents its final prompt; earlier prompts are quoteable.
  if (
    scheduled &&
    !closedTurnRow(scheduledPlacement?.turnFolds, eventId)?.row?.replyAnchorId &&
    scheduledPlacement?.getRow(scheduled).skipsContext
  )
    return null;
  if (
    eventId !== replyAboveId &&
    displayedReplyTarget(eventId, p?.attachmentSends?.anchorByTail) !== replyAboveId
  )
    return { eventId };
  return scheduled ? { eventId, localTarget: scheduled } : null;
};

/** Explicit human replies quote an in-place scheduled prompt; automatic answers do not. */
export const visibleTimelineReply = (
  reply: TimelineReply | null | undefined,
  trustedAgent: boolean
) => (reply?.localTarget && trustedAgent ? undefined : (reply ?? undefined));
