import type { SubmissionMessageGroup, SubmissionMessageGroups } from '../submissionMessageGroups';
import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../../matrix/room';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { isTranscribingPlaceholder } from '../../matrix/protocol/transcribingPlaceholder';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { voiceTranscriptHtml, voiceTranscriptText } from '../../messages/voiceTranscripts';
import { getReplyTiming } from '../../messages/replyTiming';
import { isRowlessTimelineEvent } from '../../event-store/timeline/timelineRowTypes';
import { foldTimelineRowContexts } from '../timelineRowFold';
import { visibleHtmlText, type TimelineFindEntry } from './timelineFindIndex';

type Options = {
  events: readonly MatrixEvent[];
  submissionGroups?: SubmissionMessageGroups;
  isSkipped: (event: MatrixEvent) => boolean;
  isQuietMarker?: (event: MatrixEvent) => boolean;
  isFoldBreak?: (event: MatrixEvent) => boolean;
  roomFor: (event: MatrixEvent) => Room;
  timelineSetFor: (event: MatrixEvent) => TimelineFindEntry['timelineSet'];
  voiceEchoes: ReadonlyMap<string, MatrixEvent>;
  alwaysShowSender?: boolean;
  groupStartIndex?: number;
  getAbsoluteIndex?: (index: number) => number | undefined;
  readUptoAbsoluteIndex?: number;
};

/** Project the loaded list with the same author grouping as the rows, before turn folding. */
export function timelineFindEntries({
  events,
  submissionGroups,
  isSkipped,
  isQuietMarker,
  isFoldBreak,
  roomFor,
  timelineSetFor,
  voiceEchoes,
  alwaysShowSender,
  groupStartIndex,
  getAbsoluteIndex,
  readUptoAbsoluteIndex,
}: Options): TimelineFindEntry[] {
  // A silent audit is not searchable, but its dated break ends the preceding author group.
  const isSilentFold = (event: MatrixEvent) =>
    !!isFoldBreak?.(event) && isSilentScheduledEvent(event, roomFor(event));
  const isDatedFold = (index: number) => {
    const event = events[index];
    return !!event && isSilentFold(event);
  };
  const contexts = foldTimelineRowContexts({
    indexes: events.map((_, index) => index),
    getEvent: (index) => events[index],
    isSkipped: (event) =>
      !!submissionGroups?.hiddenEventIds.has(event.getId() ?? '') ||
      (!submissionGroups?.byAnchor.has(event.getId() ?? '') &&
        isSkipped(event) &&
        !isSilentFold(event)),
    isQuietMarker,
    isFoldBreak: (index) => {
      const event = events[index];
      return !!event && !!isFoldBreak?.(event);
    },
    isDatedFold,
    groupStartIndex,
    getAbsoluteIndex:
      getAbsoluteIndex && ((index) => (isDatedFold(index) ? undefined : getAbsoluteIndex(index))),
    readUptoAbsoluteIndex,
  });
  const entryFor = (
    event: MatrixEvent,
    context: ReturnType<typeof contexts.get>,
    submission?: SubmissionMessageGroup
  ): TimelineFindEntry[] => {
    const id = event.getId();
    if (
      !id ||
      event.isRedacted() ||
      isSilentScheduledEvent(event, roomFor(event)) ||
      isRowlessTimelineEvent(event) ||
      isQuietMarker?.(event)
    )
      return [];
    const timelineSet = timelineSetFor(event);
    const edited = getEditedEvent(id, event, timelineSet);
    const content = getLatestMessageContent(event, edited);
    const sender = event.getSender() ?? '';
    const room = roomFor(event);
    const fromAgent = isTrustedMindroomAgent(sender, room.myUserId, room);
    const showSender =
      context &&
      (!!alwaysShowSender ||
        !context.collapse ||
        (fromAgent &&
          (!!getAiRunInfo(content) || !!getReplyTiming(event.getTs(), content, edited))));
    const senderName = showSender
      ? (getMemberDisplayName(room, sender) ?? getMxIdLocalPart(sender) ?? sender)
      : undefined;
    const echo = voiceEchoes.get(id);
    let voiceTranscript: string | undefined;
    if (echo) {
      const transcript = getLatestMessageContent(
        echo,
        getEditedEvent(echo.getId() ?? '', echo, timelineSet)
      );
      if (!isTranscribingPlaceholder(transcript)) {
        const html = voiceTranscriptHtml(transcript);
        voiceTranscript = html ? visibleHtmlText(html) : voiceTranscriptText(transcript);
      }
    }
    return [
      {
        event,
        timelineSet,
        senderName,
        voiceTranscript,
        submissionAttachment: submission?.inlineFileIds.has(id)
          ? 'inline'
          : submission && event !== submission.caption
            ? 'standalone'
            : undefined,
      },
    ];
  };
  return events.flatMap((anchor, index) => {
    const context = contexts.get(index);
    if (!context) return [];
    const group = submissionGroups?.byAnchor.get(anchor.getId() ?? '');
    if (!group) return entryFor(anchor, context);
    const members = group.caption ? [group.caption, ...group.attachments] : group.attachments;
    return members.flatMap((member) =>
      entryFor(member, member === anchor ? context : undefined, group)
    );
  });
}
