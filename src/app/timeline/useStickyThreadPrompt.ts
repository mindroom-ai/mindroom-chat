import { useLayoutEffect, useState } from 'react';
import { EventType, MsgType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { getReplyPreviewText } from '../event-store/threads/threadMessagePreview';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { getEventElementById } from '../event-store/timeline/timelineScrollUtils';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { matchesEnum } from '../lib/matchesEnum';
import { coalesceOnNextFrame } from '../lib/nextPaint';
import { roomTrustContextFor } from '../matrix/protocol/agentTrustStore';
import { getLongTextMxcUri } from '../matrix/protocol/longText';
import {
  findPasteMarkersInText,
  getPasteAttachmentFile,
  MINDROOM_PASTE_MARKER_START,
} from '../matrix/protocol/pasteAttachmentMarker';
import { getThreadSummaryInfo } from '../matrix/protocol/threadSummary';
import { isTranscribingPlaceholder } from '../matrix/protocol/transcribingPlaceholder';
import { trimReplyFromBody } from '../matrix/room';
import { MEDIA_SPOILER_PROPERTY } from '../matrix/send/msgContent';
import { readCanvasResponse } from '../messages/canvas/canvasMessages';
import { getMediaCaption } from '../messages/content/bodyUrls';
import { voiceTranscriptHtml, voiceTranscriptText } from '../messages/voiceTranscripts';
import { renderComposerMarkdown } from '../rich-text/markdown/composerMarkdown';
import { revealDirectionControls } from '../ui/directional';
import {
  readableScrollBounds,
  readThreadHeaderBottomGap,
  THREAD_HEADER_ATTRIBUTE,
  THREAD_HEADER_BANNER_ATTRIBUTE,
} from '../ui/styles/threadHeaderInset';
import type { AttachmentSendRows } from './attachmentSendRows';
import { visibleHtmlText } from './find/timelineFindIndex';
import { genuineReplyEventId } from './timelineRowFold';
import type { TimelineListLedger } from './TimelineViewport';
import { isTurnAnswer, isTurnWake, startsTurn } from './useThreadTurnFolds';
import { readVirtualizerHoldOffset } from './virtualizerPort';

const disclosureTag = /<details(?=[\s/>]|$)/i;
const mediaTypes = new Set<unknown>([MsgType.Image, MsgType.Video, MsgType.Audio, MsgType.File]);

export const stickyPromptBody = (content: Record<string, unknown>) => {
  const { msgtype, formatted_body: html } = content;
  let { body } = content;
  if (msgtype !== MsgType.Text) {
    if (
      !mediaTypes.has(msgtype) ||
      content[MEDIA_SPOILER_PROPERTY] === true ||
      (msgtype === MsgType.File && getPasteAttachmentFile(content))
    )
      return undefined;
    body = getMediaCaption(content);
  }
  // These rows can replace the wire body, even for the viewer's own sends.
  if (
    typeof body !== 'string' ||
    readCanvasResponse(content) ||
    isTranscribingPlaceholder(content) ||
    getThreadSummaryInfo(content) ||
    getLongTextMxcUri(content)
  )
    return undefined;
  const source = trimReplyFromBody(body.replace(/\r\n/g, '\n'));
  let visible = '';
  let end = 0;
  for (const { index, length } of findPasteMarkersInText(source)) {
    visible += `${source.slice(end, index)} `;
    end = index + length;
  }
  const text = end ? (visible + source.slice(end)).trim() : source;
  // Drop a complete leading Markdown quote, but never treat a broken Matrix fallback as one.
  const prose = text.replace(/^(?!>[ \t]*<)(?:>[^\n]*\n)+[ \t]*\n/, '');
  // The row hides quoted, spoiled or disclosed text and replaces serialized paste markers.
  if (
    !prose.trim() ||
    /^\s*>/.test(prose) ||
    text.includes(MINDROOM_PASTE_MARKER_START) ||
    disclosureTag.test(text) ||
    (typeof html === 'string' && (/data-mx-spoiler/i.test(html) || disclosureTag.test(html))) ||
    (text.indexOf('||') !== text.lastIndexOf('||') &&
      renderComposerMarkdown(text).includes('<span data-mx-spoiler'))
  )
    return undefined;
  return prose;
};

type Prompt = { id: string; index: number; text: string };
type TurnRows = {
  room: Room;
  viewerId?: string;
  events: readonly MatrixEvent[];
  attachmentSends?: AttachmentSendRows;
  voiceEchoes?: ReadonlyMap<string, MatrixEvent>;
  threadLoadOlderAt?: number;
  getContent: (event: MatrixEvent) => Record<string, unknown>;
  isHidden: (event: MatrixEvent) => boolean;
  isQuietMarker: (event: MatrixEvent) => boolean;
  wakeBreaksBefore: () => ReadonlySet<string> | undefined;
};

/** Index the visible answer rows once per history revision, including unfinished turns. */
export const indexStickyPrompts = ({
  room,
  viewerId,
  events,
  attachmentSends,
  voiceEchoes,
  threadLoadOlderAt,
  getContent,
  isHidden,
  isQuietMarker,
  wakeBreaksBefore,
}: TurnRows) => {
  const byAnswer = new Map<string, Prompt>();
  if (!viewerId) return byAnswer;
  const promptsById = new Map<string, Prompt>();
  const wakes = wakeBreaksBefore();
  let prompt: Prompt | undefined;
  events.forEach((event, index) => {
    const id = event.getId();
    // The load-older control marks a gap after the isolated root (or before row zero).
    if (threadLoadOlderAt === index - 1 || (id && wakes?.has(id))) prompt = undefined;
    if (id && attachmentSends?.anchorByTail.has(id)) return;
    const roomFor = roomTrustContextFor(event.getRoomId(), room);
    if (startsTurn(event, viewerId, roomFor)) {
      prompt = undefined;
      if (
        !id ||
        event.getSender() !== viewerId ||
        event.isRedacted() ||
        isTurnWake(event) ||
        !matchesEnum(event.getType(), EventType.RoomMessage) ||
        isHidden(event) ||
        isQuietMarker(event)
      )
        return;
      const caption = attachmentSends?.byAnchor.get(id)?.caption;
      if (
        caption &&
        caption !== event &&
        (caption.isRedacted() || isTurnWake(caption) || isQuietMarker(caption))
      )
        return;
      const content = getContent(caption ?? event);
      const echo = !caption && content[MEDIA_SPOILER_PROPERTY] !== true && voiceEchoes?.get(id);
      const transcript = echo && !echo.isRedacted() ? getContent(echo) : undefined;
      const html = transcript && voiceTranscriptHtml(transcript);
      const body = stickyPromptBody(
        transcript && !isTranscribingPlaceholder(transcript)
          ? {
              ...transcript,
              msgtype: MsgType.Text,
              body: html ? visibleHtmlText(html) : voiceTranscriptText(transcript),
              formatted_body: html,
            }
          : content
      );
      const text = body && getReplyPreviewText(room, { body });
      if (text) {
        prompt = { id, index, text: revealDirectionControls(text) };
        promptsById.set(id, prompt);
      }
    } else if (
      matchesEnum(event.getType(), EventType.RoomMessageEncrypted) ||
      event.isDecryptionFailure()
    ) {
      // Until it decrypts, it might be another person's prompt.
      prompt = undefined;
    } else if (
      id &&
      !isRowlessTimelineEvent(event) &&
      !isHidden(event) &&
      isTurnAnswer(event, getContent, isQuietMarker, viewerId, roomFor, { liveNotice: true })
    ) {
      // An explicit reply to an unavailable or ineligible row isn't part of the latest turn.
      const target = genuineReplyEventId(event);
      const anchor = target && (attachmentSends?.anchorByTail.get(target) ?? target);
      const answered = anchor ? promptsById.get(anchor) : prompt;
      if (answered) byAnswer.set(id, answered);
    }
  });
  return byAnswer;
};

export const useStickyThreadPrompt = (
  byAnswer: ReadonlyMap<string, Prompt> | undefined,
  list: TimelineListLedger,
  scrollElement: HTMLDivElement | null,
  indexOffset: number
) => {
  const [shown, setShown] = useState<Prompt>();
  const refresh = () => {
    const inner = list.ledger.virtualInnerRef.current;
    let next: Prompt | undefined;
    if (byAnswer?.size && scrollElement?.clientHeight && inner) {
      const { top, bottom } = readableScrollBounds(scrollElement);
      const { elementsCache, measurementsCache } = list.virtualizer;
      let first: { id: string; start: number } | undefined;
      // Only mounted tiles, not the history. A human row or a turn break at the edge is not an answer.
      for (const [id, tile] of elementsCache) {
        if (typeof id !== 'string' || !inner.contains(tile)) continue;
        const rect = tile.getBoundingClientRect();
        if (
          rect.bottom > top &&
          rect.top < bottom &&
          rect.height > 0 &&
          (!first || rect.top < first.start)
        )
          first = { id, start: rect.top };
      }
      const prompt = first && byAnswer.get(first.id);
      if (prompt) {
        const tile = elementsCache.get(prompt.id);
        const row = tile && inner.contains(tile) ? getEventElementById(tile, prompt.id) : null;
        const item = measurementsCache[prompt.index + indexOffset];
        const end =
          row?.getBoundingClientRect().bottom ??
          (item?.key === prompt.id
            ? inner.getBoundingClientRect().top -
              readVirtualizerHoldOffset(list.virtualizer) +
              item.end
            : Infinity);
        // A collapsed banner can leave text visible beside it, not just in the gap below it.
        const header = scrollElement.querySelector(`:scope > [${THREAD_HEADER_ATTRIBUTE}]`);
        const covered = header?.querySelector(`[${THREAD_HEADER_BANNER_ATTRIBUTE}="partial"]`)
          ? header.getBoundingClientRect().top
          : top - readThreadHeaderBottomGap(scrollElement);
        if (end <= covered) next = prompt;
      }
    }
    if (shown?.id !== next?.id || shown?.text !== next?.text) setShown(next);
  };
  const refreshRef = useLatestRef(refresh);
  const watching = !!byAnswer?.size;
  useLayoutEffect(() => {
    if (!watching || !scrollElement) return undefined;
    const { schedule, cancel } = coalesceOnNextFrame(() => refreshRef.current());
    scrollElement.addEventListener('scroll', schedule, { passive: true });
    return () => {
      scrollElement.removeEventListener('scroll', schedule);
      cancel();
    };
  }, [watching, scrollElement, refreshRef]);
  useLayoutEffect(refresh);
  return byAnswer ? shown : undefined;
};
