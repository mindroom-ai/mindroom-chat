import type { MouseEventHandler, ReactNode } from 'react';
import type { EventTimelineSet, MatrixEvent } from 'matrix-js-sdk';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { HistoricalActivityReader } from '../../plugins/historicalActivity';
import type { useThreadApprovalTimeline } from '../../approvals/useThreadApprovalTimeline';
import type { ThreadSummaryTimelinePlan } from '../../event-store/threads/threadSummaryTimeline';
import type { PasteAttachmentPlan } from '../../messages/pasteAttachments';
import type { VoiceTranscriptPlan } from '../../messages/voiceTranscripts';
import type { ReplyCardPlan } from '../replyCards';
import type { ModelChangePlan } from '../../messages/modelChanges';
import type { WorkflowRunShelfPlan } from '../../messages/workflow-run/workflowRunShelves';
import type { PluginMessageGroupPlan } from '../pluginMessageGroups';
import type { AttachmentSendRows } from '../attachmentSendRows';
import type { TimelineReply } from '../timelineReply';

export type TimelineMessageRow = Readonly<{
  eventId: string;
  event: MatrixEvent;
  index: number;
  timelineSet: EventTimelineSet;
  collapse: boolean;
  multiAttachmentGroup?: boolean;
  highlighted: boolean;
  /** Undefined for unprojected rows; null if projection suppressed the quote. */
  reply?: TimelineReply | null;
  /** A quiet marker row's earlier markers of its run, shown beside it in one row (timelineRowFold). */
  quietRun?: readonly TimelineMessageRow[];
}>;

export type EmbeddedReceipt = { receipt: ReactNode; showEventId: boolean };

export type TimelineEventRenderer = (
  row: TimelineMessageRow,
  data: TimelineMessageData,
  embeddedReceipt?: EmbeddedReceipt
) => ReactNode | null;

export type TimelineMessageData = {
  threadRecordMap: ReadonlyMap<string, ThreadRecord>;
  approvalTimeline: ReturnType<typeof useThreadApprovalTimeline>;
  threadSummaryTimeline: ThreadSummaryTimelinePlan;
  /** Secret request cards whose line a reply of the thread has mounted, so their own rows hide. */
  secretRequestTimeline: { hiddenEventIds: ReadonlySet<string> };
  /** Folded voice echoes and local transcribing indicators for the drawn rows. */
  voiceTranscripts: VoiceTranscriptPlan;
  pasteAttachments?: PasteAttachmentPlan;
  attachmentSends?: AttachmentSendRows;
  workflowRunShelves?: WorkflowRunShelfPlan;
  pluginGroups?: PluginMessageGroupPlan;
  /** An enabled plugin's historical notice or join line, in the room timeline only. */
  readHistoricalActivity?: HistoricalActivityReader;
  /** The open thread's canvases and reminders drawn as cards under their replies; rows hide. */
  replyCards?: ReplyCardPlan;
  /** Applied model changes: one line at the acknowledgement, the command's row hidden. */
  modelChanges: ModelChangePlan;
  handleOpenReply: MouseEventHandler;
  /** A loaded reply hidden by an extension or an ignored room thread is not quoteable. */
  isHiddenByPluginId?: (eventId: string) => boolean;
  /** Exact visible-history targets, including supplemental rows the SDK does not own. */
  threadEventMap?: ReadonlyMap<string, MatrixEvent>;
  isScheduledPromptRow?: (event: MatrixEvent) => boolean;
  /** In a fork, the IDs of its parent's messages shown before its own: rows read-only here. */
  forkPrefixEventIds?: ReadonlySet<string>;
};

/** What reading a row as a quiet marker needs of the timeline's data. */
export type QuietMarkerData = Pick<
  TimelineMessageData,
  'threadSummaryTimeline' | 'modelChanges' | 'forkPrefixEventIds'
>;

export type { TimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
