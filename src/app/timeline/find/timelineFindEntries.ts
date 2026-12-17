import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  historicalActivityText,
  type HistoricalActivityReader,
} from '../../plugins/historicalActivity';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../../matrix/room';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { isQuietLiveReply } from '../../matrix/client/syncedEdits';
import { isSilentScheduledEvent, readSilentRun } from '../../matrix/protocol/silentScheduleRun';
import { isTranscribingPlaceholder } from '../../matrix/protocol/transcribingPlaceholder';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { voiceTranscriptHtml, voiceTranscriptText } from '../../messages/voiceTranscripts';
import { getReplyTiming } from '../../messages/replyTiming';
import { isRowlessTimelineEvent } from '../../event-store/timeline/timelineRowTypes';
import { foldTimelineRowContexts } from '../timelineRowFold';
import { visibleHtmlText, type TimelineFindEntry } from './timelineFindIndex';

type Options = {
  events: readonly MatrixEvent[];
  isSkipped: (event: MatrixEvent) => boolean;
  hasContentAfter?: (event: MatrixEvent) => boolean;
  readHistoricalActivity?: HistoricalActivityReader;
  isQuietMarker?: (event: MatrixEvent) => boolean;
  isFoldBreak?: (event: MatrixEvent) => boolean;
  roomFor: (event: MatrixEvent) => Room;
  timelineSetFor: (event: MatrixEvent) => TimelineFindEntry['timelineSet'];
  voiceEchoes: ReadonlyMap<string, MatrixEvent>;
  alwaysShowSender?: boolean;
  chronologicalRoom?: boolean;
  sanitizeOptions?: TimelineFindEntry['sanitizeOptions'];
  groupStartIndex?: number;
  getAbsoluteIndex?: (index: number) => number | undefined;
  readUptoAbsoluteIndex?: number;
};

/** Project the loaded list with the same author grouping as the rows, before turn folding. */
export function timelineFindEntries({
  events,
  isSkipped,
  hasContentAfter,
  readHistoricalActivity,
  isQuietMarker,
  isFoldBreak,
  roomFor,
  timelineSetFor,
  voiceEchoes,
  alwaysShowSender,
  chronologicalRoom,
  sanitizeOptions,
  groupStartIndex,
  getAbsoluteIndex,
  readUptoAbsoluteIndex,
}: Options): TimelineFindEntry[] {
  // Neither silent fold is searchable; both end the preceding group, but only audits own a date.
  const isSilent = (event: MatrixEvent) => {
    const room = roomFor(event);
    return isSilentScheduledEvent(event, room) || isQuietLiveReply(event, room);
  };
  const isSilentFold = (event: MatrixEvent) => !!isFoldBreak?.(event) && isSilent(event);
  const isDatedFold = (index: number) => {
    const event = events[index];
    return !!event && isSilentFold(event) && !!readSilentRun(event);
  };
  const contexts = foldTimelineRowContexts({
    indexes: events.map((_, index) => index),
    getEvent: (index) => events[index],
    isSkipped: (event) =>
      !isSilentFold(event) && (isSkipped(event) || isQuietLiveReply(event, roomFor(event))),
    hasContentAfter,
    breaksAuthorGroup: readHistoricalActivity
      ? (event) => readHistoricalActivity(event) !== undefined
      : undefined,
    isQuietMarker,
    isFoldBreak: (index) => {
      const event = events[index];
      return !!event && !!isFoldBreak?.(event);
    },
    isDatedFold,
    groupStartIndex,
    getAbsoluteIndex:
      getAbsoluteIndex &&
      ((index) => {
        const event = events[index];
        return event && isSilentFold(event) ? undefined : getAbsoluteIndex(index);
      }),
    readUptoAbsoluteIndex,
  });
  return events.flatMap<TimelineFindEntry>((event, index) => {
    const id = event.getId();
    const context = contexts.get(index);
    if (
      !id ||
      !context ||
      event.isRedacted() ||
      isSilent(event) ||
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
      { event, timelineSet, senderName, voiceTranscript, chronologicalRoom, sanitizeOptions },
    ];
  });
}
