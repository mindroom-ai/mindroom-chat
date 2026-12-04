import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../../matrix/room';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { isTranscribingPlaceholder } from '../../matrix/protocol/transcribingPlaceholder';
import { isMindroomAgentUserId } from '../../matrix/protocol/agentIdentity';
import { voiceTranscriptHtml, voiceTranscriptText } from '../../messages/voiceTranscripts';
import { getReplyTiming } from '../../messages/replyTiming';
import { isRowlessTimelineEvent } from '../../event-store/timeline/timelineRowTypes';
import { foldTimelineRowContexts } from '../timelineRowFold';
import { visibleHtmlText, type TimelineFindEntry } from './timelineFindIndex';

type Options = {
  events: readonly MatrixEvent[];
  isSkipped: (event: MatrixEvent) => boolean;
  isQuietMarker?: (event: MatrixEvent) => boolean;
  isFoldBreak?: (index: number) => boolean;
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
  const contexts = foldTimelineRowContexts({
    indexes: events.map((_, index) => index),
    getEvent: (index) => events[index],
    isSkipped,
    isQuietMarker,
    isFoldBreak,
    groupStartIndex,
    getAbsoluteIndex,
    readUptoAbsoluteIndex,
  });
  return events.flatMap((event, index) => {
    const id = event.getId();
    const context = contexts.get(index);
    if (
      !id ||
      !context ||
      event.isRedacted() ||
      isRowlessTimelineEvent(event) ||
      isQuietMarker?.(event)
    )
      return [];
    const timelineSet = timelineSetFor(event);
    const edited = getEditedEvent(id, event, timelineSet);
    const content = getLatestMessageContent(event, edited);
    const sender = event.getSender() ?? '';
    const showSender =
      !!alwaysShowSender ||
      !context.collapse ||
      !!getAiRunInfo(content) ||
      (isMindroomAgentUserId(sender) && !!getReplyTiming(event.getTs(), content, edited));
    const senderName = showSender
      ? (getMemberDisplayName(roomFor(event), sender) ?? getMxIdLocalPart(sender) ?? sender)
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
    return [{ event, timelineSet, senderName, showSender, voiceTranscript }];
  });
}
