import { isTag, isText, type ChildNode } from 'domhandler';
import {
  EventType,
  MsgType,
  RelationType,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { TEXT_MSGTYPES } from '../../event-store/timeline/timelineRowTypes';
import { matchesEnum } from '../../lib/matchesEnum';
import { getEditedEvent, getLatestMessageContent, trimReplyFromBody } from '../../matrix/room';
import { isMindroomAgentUserIdForViewer } from '../../matrix/protocol/agentIdentity';
import { getCachedLongTextContent } from '../../matrix/protocol/longText';
import { sanitizeContent } from '../../matrix/protocol/untrustedContent';
import { getRenderableLongTextSource } from '../../messages/content/renderableLongText';
import { withTextBodyHtmlFallback } from '../../messages/content/textBodyHtmlFallback';
import { visibleAttachmentFilename } from '../../messages/content/MsgTypeRenderers';
import { getFormattedMessageBody, getMediaCaption } from '../../messages/content/bodyUrls';
import { parseHtmlToDom } from '../../rich-text/parseHtml';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { createFindText, isFindBlock, isFindPreformatted } from './timelineFindText';

export type TimelineFindField = 'sender' | 'body' | 'caption' | 'transcript';
export type TimelineFindOccurrence = {
  eventId: string;
  field: TimelineFindField;
  occurrenceInField: number;
  occurrenceInEvent: number;
};
export type TimelineFindEntry = {
  event: MatrixEvent;
  timelineSet?: EventTimelineSet;
  senderName?: string;
  voiceTranscript?: string;
};

type SearchableField = { field: TimelineFindField; text: string };
const MEDIA_TYPES = new Set<string>([MsgType.Image, MsgType.Video, MsgType.Audio, MsgType.File]);
export const visibleHtmlText = (html: string): string => {
  const projection = createFindText();
  const read = (nodes: readonly ChildNode[], preserve = false) => {
    for (const node of nodes) {
      if (isText(node)) projection.add(node.data, preserve);
      if (!isTag(node)) continue;
      const block = isFindBlock(node.name);
      if (block) projection.blockBreak();
      read(node.children, preserve || isFindPreformatted(node.name));
      if (block) projection.blockBreak();
    }
  };
  read(parseHtmlToDom(sanitizeCustomHtml(html)));
  return projection.text();
};

export function extractSearchableFields(
  entry: TimelineFindEntry,
  mx?: MatrixClient
): SearchableField[] {
  const { event, timelineSet, senderName, voiceTranscript } = entry;
  if (
    event.isRedacted() ||
    !matchesEnum(event.getType(), EventType.RoomMessage) ||
    event.isRelation(RelationType.Replace) ||
    event.isRelation(RelationType.Annotation)
  )
    return [];

  const content = getLatestMessageContent(
    event,
    getEditedEvent(event.getId() ?? '', event, timelineSet)
  );
  if (content.msgtype === 'm.bad.encrypted') return [];
  const fields: SearchableField[] = [];
  const add = (field: TimelineFindField, text: unknown) => {
    if (typeof text === 'string' && text.trim()) fields.push({ field, text });
  };
  add('sender', senderName);
  const fromAgent = isMindroomAgentUserIdForViewer(event.getSender(), mx?.getUserId());
  const sidecar = getRenderableLongTextSource(content, fromAgent, event);
  const msgType = typeof content.msgtype === 'string' ? content.msgtype : '';
  const isText = TEXT_MSGTYPES.has(msgType);
  const isMedia = MEDIA_TYPES.has(msgType);
  if (sidecar || isText || isMedia || matchesEnum(msgType, MsgType.Location)) {
    // Hydration replaces the preview. Read the same in-memory content as the renderer without
    // downloading a sidecar just to search it (or counting the preview twice).
    const display = sidecar
      ? sanitizeContent(
          (mx && getCachedLongTextContent(sidecar, mx)) ?? sidecar.previewContent,
          fromAgent
        )
      : fromAgent && isText
        ? withTextBodyHtmlFallback(content, fromAgent)
        : content;
    const html = getFormattedMessageBody(display);
    const body = html
      ? visibleHtmlText(html)
      : trimReplyFromBody(typeof display.body === 'string' ? display.body : '');
    if (!sidecar && isMedia) {
      add('body', visibleAttachmentFilename(content));
      if (getMediaCaption(content)) add('caption', body);
    } else {
      add('body', body);
    }
  }
  add('transcript', voiceTranscript);
  return fields;
}

/** A literal Unicode case-insensitive search for both the index and the rendered text. */
export const timelineFindPattern = (query: string): RegExp | undefined =>
  query.trim() ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu') : undefined;

export function buildTimelineFindIndex(
  entries: readonly TimelineFindEntry[],
  rawQuery: string,
  mx?: MatrixClient
): TimelineFindOccurrence[] {
  const pattern = timelineFindPattern(rawQuery);
  if (!pattern) return [];
  const occurrences: TimelineFindOccurrence[] = [];
  for (const entry of entries) {
    const eventId = entry.event.getId();
    if (!eventId) continue;
    let occurrenceInEvent = 0;
    for (const { field, text } of extractSearchableFields(entry, mx)) {
      let occurrenceInField = 0;
      while (pattern.test(text)) {
        occurrences.push({
          eventId,
          field,
          occurrenceInField,
          occurrenceInEvent,
        });
        occurrenceInField += 1;
        occurrenceInEvent += 1;
      }
    }
  }
  return occurrences;
}

export const sameTimelineFindOccurrence = (
  a: TimelineFindOccurrence,
  b: TimelineFindOccurrence | undefined
) => a.eventId === b?.eventId && a.field === b.field && a.occurrenceInField === b.occurrenceInField;

export function resolveActiveMatchIndex(
  occurrences: readonly TimelineFindOccurrence[],
  previous: TimelineFindOccurrence | undefined,
  visibleEventIds?: ReadonlySet<string>
): number {
  if (previous) {
    const exact = occurrences.findIndex((match) => sameTimelineFindOccurrence(match, previous));
    if (exact >= 0) return exact;
    let closest = -1;
    let distance = Infinity;
    occurrences.forEach((match, index) => {
      if (match.eventId !== previous.eventId) return;
      const delta = Math.abs(match.occurrenceInEvent - previous.occurrenceInEvent);
      if (delta < distance) {
        closest = index;
        distance = delta;
      }
    });
    if (closest >= 0) return closest;
  }
  const visible = visibleEventIds?.size
    ? occurrences.findIndex(({ eventId }) => visibleEventIds.has(eventId))
    : -1;
  return visible >= 0 ? visible : occurrences.length - 1;
}
