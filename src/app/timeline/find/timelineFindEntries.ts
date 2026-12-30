import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  historicalActivityBoundary,
  historicalActivityText,
  type HistoricalActivityReader,
} from '../../plugins/historicalActivity';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../../matrix/room';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { readAgentNotice } from '../../matrix/protocol/agentNotices';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { isTranscribingPlaceholder } from '../../matrix/protocol/transcribingPlaceholder';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { voiceTranscriptHtml, voiceTranscriptText } from '../../messages/voiceTranscripts';
import { getReplyTiming } from '../../messages/replyTiming';
import { triggerWakePromptHtml } from '../../messages/triggerWakePromptHtml';
import { revealDirectionControls } from '../../ui/directional';
import { isRowlessTimelineEvent } from '../../event-store/timeline/timelineRowTypes';
import {
  foldTimelineRowContexts,
  timelineRow,
  type ThreadAuthorContinuation,
} from '../timelineRowFold';
import type { MembershipFoldView } from '../membershipFolds';
import { visibleHtmlText, type TimelineFindEntry } from './timelineFindIndex';
import { createFindText } from './timelineFindText';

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

// Match the marker's visible prompt, whether the wake stands alone or belongs to a quiet fold.
const wakeMarkerEntry = (
  event: MatrixEvent,
  content: Record<string, unknown>
): TimelineFindEntry | undefined => {
  const notice = readAgentNotice(content, event.getTs());
  if (notice?.kind === 'trigger-wake')
    return {
      event,
      bodyText: visibleHtmlText(`<pre>${triggerWakePromptHtml(notice.wake.prompt)}</pre>`),
    };
  if (notice?.kind !== 'todo-poke') return undefined;
  const projection = createFindText();
  for (const { title } of notice.poke.items) {
    projection.add(revealDirectionControls(title), false);
    projection.blockBreak();
  }
  return { event, bodyText: projection.text() };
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
  // Quiet folds end the preceding author group, but their absorbed prompts are still searchable.
  const projection = { membershipFolds, isMessageHidden: isSkipped };
  const contexts = foldTimelineRowContexts({
    indexes: events.map((_, index) => index),
    getEvent: (index) => events[index],
    getRow: (event) => timelineRow(event, projection),
    continuesAfterMetadata,
    hasContentAfter,
    breaksAuthorGroup: breaksAuthorGroup ?? historicalActivityBoundary(readHistoricalActivity),
    isQuietMarker,
    groupStartIndex,
    getAbsoluteIndex,
    readUptoAbsoluteIndex,
  });
  return events.flatMap<TimelineFindEntry>((event, index) => {
    const id = event.getId();
    const context = contexts.get(index);
    const fold = id ? membershipFolds?.breaks.get(id)?.fold : undefined;
    if (fold && 'runs' in fold) {
      return fold.runs.flatMap(({ wake }) => {
        if (!wake) return [];
        const marker = wakeMarkerEntry(wake.event, wake.content);
        if (marker) return [marker];
        const sender = wake.event.getSender() ?? '';
        return [
          {
            event: wake.event,
            timelineSet: timelineSetFor(wake.event),
            senderName:
              getMemberDisplayName(roomFor(wake.event), sender) ?? getMxIdLocalPart(sender),
            chronologicalRoom,
            sanitizeOptions,
          },
        ];
      });
    }
    if (
      !id ||
      !context ||
      event.isRedacted() ||
      isSilentScheduledEvent(event, roomFor(event)) ||
      isRowlessTimelineEvent(event)
    )
      return [];
    const timelineSet = timelineSetFor(event);
    const quietMarker = isQuietMarker?.(event);
    const activityBody = quietMarker
      ? undefined
      : historicalActivityText(readHistoricalActivity?.(event));
    if (activityBody !== undefined) return [{ event, bodyText: activityBody }];
    const edited = getEditedEvent(id, event, timelineSet);
    const content = getLatestMessageContent(event, edited);
    const sender = event.getSender() ?? '';
    const room = roomFor(event);
    const fromAgent = isTrustedMindroomAgent(sender, room.myUserId, room);
    const marker = fromAgent && wakeMarkerEntry(event, content);
    if (marker) return [marker];
    if (quietMarker) return [];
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
