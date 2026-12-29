import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  historicalActivityText,
  type HistoricalActivityReader,
} from '../../plugins/historicalActivity';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../../matrix/room';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { isTranscribingPlaceholder } from '../../matrix/protocol/transcribingPlaceholder';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { voiceTranscriptHtml, voiceTranscriptText } from '../../messages/voiceTranscripts';
import { getReplyTiming } from '../../messages/replyTiming';
import { isRowlessTimelineEvent } from '../../event-store/timeline/timelineRowTypes';
import {
  foldTimelineRowContexts,
  timelineRow,
  type ThreadAuthorContinuation,
} from '../timelineRowFold';
import type { MembershipFoldView } from '../membershipFolds';
import { visibleHtmlText, type TimelineFindEntry } from './timelineFindIndex';

type Options = {
  events: readonly MatrixEvent[];
  isSkipped: (event: MatrixEvent) => boolean;
  continuesAfterMetadata?: ThreadAuthorContinuation;
  breaksAuthorGroup?: (event: MatrixEvent) => boolean;
  hasContentAfter?: (event: MatrixEvent) => boolean;
  readHistoricalActivity?: HistoricalActivityReader;
  isQuietMarker?: (event: MatrixEvent) => boolean;
  membershipFolds?: MembershipFoldView;
  roomFor: (event: MatrixEvent) => Room;
  timelineSetFor: (event: MatrixEvent) => TimelineFindEntry['timelineSet'];
  voiceEchoes: ReadonlyMap<string, MatrixEvent>;
  alwaysShowSender?: boolean;
  chronologicalRoom?: boolean;
  sanitizeOptions?: TimelineFindEntry['sanitizeOptions'];
  canvasTitlesFor?: (id: string) => TimelineFindEntry['canvasTitles'];
  groupStartIndex?: number;
  getAbsoluteIndex?: (index: number) => number | undefined;
  readUptoAbsoluteIndex?: number;
};

/** Project the loaded list with the same author grouping as the rows, before turn folding. */
export function timelineFindEntries({
  events,
  isSkipped,
  continuesAfterMetadata,
  breaksAuthorGroup,
  hasContentAfter,
  readHistoricalActivity,
  isQuietMarker,
  membershipFolds,
  roomFor,
  timelineSetFor,
  voiceEchoes,
  alwaysShowSender,
  chronologicalRoom,
  sanitizeOptions,
  canvasTitlesFor,
  groupStartIndex,
  getAbsoluteIndex,
  readUptoAbsoluteIndex,
}: Options): TimelineFindEntry[] {
  // A silent audit is not searchable, but its break ends the preceding author group.
  const projection = { membershipFolds, isMessageHidden: isSkipped };
  const contexts = foldTimelineRowContexts({
    indexes: events.map((_, index) => index),
    getEvent: (index) => events[index],
    getRow: (event) => timelineRow(event, projection),
    continuesAfterMetadata,
    hasContentAfter,
    breaksAuthorGroup:
      breaksAuthorGroup ??
      (readHistoricalActivity && ((event) => readHistoricalActivity(event) !== undefined)),
    isQuietMarker,
    groupStartIndex,
    getAbsoluteIndex,
    readUptoAbsoluteIndex,
  });
  return events.flatMap<TimelineFindEntry>((event, index) => {
    const id = event.getId();
    const context = contexts.get(index);
    if (
      !id ||
      !context ||
      event.isRedacted() ||
      isSilentScheduledEvent(event, roomFor(event)) ||
      isRowlessTimelineEvent(event) ||
      isQuietMarker?.(event)
    )
      return [];
    const timelineSet = timelineSetFor(event);
    const historicalActivityBody = historicalActivityText(readHistoricalActivity?.(event));
    if (historicalActivityBody !== undefined) return [{ event, historicalActivityBody }];
    const edited = getEditedEvent(id, event, timelineSet);
    const content = getLatestMessageContent(event, edited);
    const sender = event.getSender() ?? '';
    const room = roomFor(event);
    const fromAgent = isTrustedMindroomAgent(sender, room.myUserId, room);
    const showSender =
      !!alwaysShowSender ||
      !context.collapse ||
      (fromAgent && (!!getAiRunInfo(content) || !!getReplyTiming(event.getTs(), content, edited)));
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
        chronologicalRoom,
        sanitizeOptions,
        canvasTitles: canvasTitlesFor?.(id),
      },
    ];
  });
}
