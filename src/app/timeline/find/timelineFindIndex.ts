import { isTag, isText, type ChildNode } from 'domhandler';
import { EventType, RelationType, type EventTimelineSet, type MatrixEvent } from 'matrix-js-sdk';
import { matchesEnum } from '../../lib/matchesEnum';
import { getEditedEvent, getLatestMessageContent, trimReplyFromBody } from '../../matrix/room';
import { MsgType } from '../../matrix/types/room';
import { visibleAttachmentFilename } from '../../messages/content/MsgTypeRenderers';
import { getFormattedMessageBody, getMediaCaption } from '../../messages/content/bodyUrls';
import { parseHtmlToDom } from '../../rich-text/parseHtml';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';

export type TimelineFindField = 'sender' | 'body' | 'caption' | 'transcript';
export type TimelineFindOccurrence = {
  eventId: string;
  field: TimelineFindField;
  occurrenceInField: number;
  occurrenceInEvent: number;
  globalIndex: number;
};
export type TimelineFindEntry = {
  event: MatrixEvent;
  timelineSet?: EventTimelineSet;
  senderName?: string;
  showSender?: boolean;
  voiceTranscript?: string;
};

type SearchableField = { field: TimelineFindField; text: string };
const MEDIA_TYPES = new Set<string>([MsgType.Image, MsgType.Video, MsgType.Audio, MsgType.File]);
const BLOCK_TAGS = new Set(
  'blockquote br caption details div h1 h2 h3 h4 h5 h6 hr li ol p pre section summary table tbody td th thead tr ul'.split(
    ' '
  )
);
export const FIND_BLOCK_SELECTOR = [...BLOCK_TAGS].join(',');

export const visibleHtmlText = (html: string): string => {
  const parts: string[] = [];
  const read = (nodes: readonly ChildNode[]) => {
    for (const node of nodes) {
      if (isText(node)) parts.push(node.data);
      if (!isTag(node)) continue;
      const block = BLOCK_TAGS.has(node.name);
      if (block) parts.push(' ');
      if (node.name === 'details' && !('open' in node.attribs)) {
        const summary = node.children.find((child) => isTag(child) && child.name === 'summary');
        if (summary) read([summary]);
      } else {
        read(node.children);
      }
      if (block) parts.push(' ');
    }
  };
  read(parseHtmlToDom(sanitizeCustomHtml(html)));
  return parts
    .join('')
    .replace(/[\t\n\f\r ]+/g, ' ')
    .trim();
};

export function extractSearchableFields(entry: TimelineFindEntry): SearchableField[] {
  const { event, timelineSet, senderName, showSender, voiceTranscript } = entry;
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
  if (showSender) add('sender', senderName);
  const html = getFormattedMessageBody(content);
  const body = html
    ? visibleHtmlText(html)
    : trimReplyFromBody(typeof content.body === 'string' ? content.body : '');
  if (typeof content.msgtype === 'string' && MEDIA_TYPES.has(content.msgtype)) {
    add('body', visibleAttachmentFilename(content));
    if (getMediaCaption(content)) add('caption', body);
  } else {
    add('body', body);
  }
  add('transcript', voiceTranscript);
  return fields;
}

/** A literal Unicode case-insensitive search, with offsets into the unmodified text for DOM ranges. */
export const timelineFindPattern = (query: string): RegExp | undefined =>
  query.trim() ? new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu') : undefined;

export function buildTimelineFindIndex(
  entries: readonly TimelineFindEntry[],
  rawQuery: string
): TimelineFindOccurrence[] {
  const pattern = timelineFindPattern(rawQuery);
  if (!pattern) return [];
  const occurrences: TimelineFindOccurrence[] = [];
  for (const entry of entries) {
    const eventId = entry.event.getId();
    if (!eventId) continue;
    let occurrenceInEvent = 0;
    for (const { field, text } of extractSearchableFields(entry)) {
      let occurrenceInField = 0;
      while (pattern.test(text)) {
        occurrences.push({
          eventId,
          field,
          occurrenceInField,
          occurrenceInEvent,
          globalIndex: occurrences.length,
        });
        occurrenceInField += 1;
        occurrenceInEvent += 1;
      }
    }
  }
  return occurrences;
}

export function resolveActiveMatchIndex(
  occurrences: readonly TimelineFindOccurrence[],
  previous: TimelineFindOccurrence | undefined,
  visibleEventIds?: ReadonlySet<string>
): number {
  if (previous) {
    const exact = occurrences.findIndex(
      (match) =>
        match.eventId === previous.eventId &&
        match.field === previous.field &&
        match.occurrenceInField === previous.occurrenceInField
    );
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
