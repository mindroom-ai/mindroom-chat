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
import { getAiRunInfo } from '../../matrix/protocol/aiRun';
import { readInteractiveQuestion } from '../../matrix/protocol/interactiveQuestion';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { getCachedLongTextContent } from '../../matrix/protocol/longText';
import { sanitizeContentForSender } from '../../matrix/protocol/untrustedContent';
import {
  getReplySlot,
  parseRenderedHtml,
  prepareAgentReplyDom,
} from '../../messages/agent-run/replyDom';
import { stripTrailingRunErrorText } from '../../messages/agent-run/runErrorHtml';
import {
  canvasFindCaption,
  type CanvasFindTitle,
} from '../../messages/canvas/canvasPlacementSlots';
import { parseToolBlockMarker, takeLeadingToolRefs } from '../../messages/agent-run/toolRefDom';
import { projectChronologicalMessageDom } from '../../messages/html/chronologicalMessageDom';
import { hasRoomMention } from '../../messages/html/roomMentions';
import { getRenderableLongTextSource } from '../../messages/content/renderableLongText';
import { withTextBodyHtmlFallback } from '../../messages/content/textBodyHtmlFallback';
import { visibleAttachmentFilename } from '../../messages/content/MsgTypeRenderers';
import { getFormattedMessageBody, getMediaCaption } from '../../messages/content/bodyUrls';
import { inlineWhiteSpace } from '../../rich-text/parseHtml';
import { sanitizeCustomHtml, type SanitizeCustomHtmlOptions } from '../../rich-text/sanitize';
import { createFindText, findPreservesWhitespace, isFindBlock } from './timelineFindText';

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
  historicalActivityBody?: string;
  voiceTranscript?: string;
  chronologicalRoom?: boolean;
  sanitizeOptions?: Pick<SanitizeCustomHtmlOptions, 'additionalAllowedUriSchemes'>;
  canvasTitles?: ReadonlyMap<string, CanvasFindTitle>;
};

type SearchableField = { field: TimelineFindField; text: string };
export type PreparedTimelineFindEntry = { eventId: string; fields: readonly SearchableField[] };

const MEDIA_TYPES = new Set<string>([MsgType.Image, MsgType.Video, MsgType.Audio, MsgType.File]);
const VISIBLE_BODY_CACHE_LIMIT = 2000;
const visibleBodyCache = new Map<string, string>();

const cachedVisibleBodyText = (key: string, project: () => string): string => {
  const cached = visibleBodyCache.get(key);
  if (cached !== undefined) {
    visibleBodyCache.delete(key);
    visibleBodyCache.set(key, cached);
    return cached;
  }
  const text = project();
  if (visibleBodyCache.size >= VISIBLE_BODY_CACHE_LIMIT) {
    const oldest = visibleBodyCache.keys().next().value;
    if (oldest !== undefined) visibleBodyCache.delete(oldest);
  }
  visibleBodyCache.set(key, text);
  return text;
};

const projectHtmlText = (
  dom: readonly ChildNode[],
  agentReply?: { questionText?: string; canvasTitles?: TimelineFindEntry['canvasTitles'] }
): string => {
  const projection = createFindText();
  const canvases = agentReply?.canvasTitles;
  const remaining = canvases && new Map(canvases);
  const addBlock = (text: string) => {
    projection.blockBreak();
    projection.add(text, false);
    projection.blockBreak();
  };
  const read = (nodes: readonly ChildNode[], preserve = false, toolBlocks = !!agentReply) => {
    for (const node of nodes) {
      if (isText(node)) projection.add(node.data, preserve);
      if (!isTag(node)) continue;
      const slot = getReplySlot(node);
      if (slot) {
        if (slot.kind === 'canvas') {
          const title = remaining?.get(slot.eventId);
          remaining?.delete(slot.eventId);
          addBlock(title ? canvasFindCaption(title, slot.label) : slot.label);
        } else if (slot.kind === 'questionCard' && agentReply?.questionText) {
          addBlock(agentReply.questionText);
        }
        continue;
      }
      const block = isFindBlock(node.name);
      if (block) projection.blockBreak();
      const children = toolBlocks
        ? takeLeadingToolRefs(node, (marker) => parseToolBlockMarker(marker) !== undefined)
        : node.children;
      // Lists, quotes and other custom blocks render their interior with the base parser.
      read(
        children,
        findPreservesWhitespace(node.name, preserve, inlineWhiteSpace(node.attribs.style)),
        toolBlocks && (node.name === 'div' || node.name === 'details')
      );
      if (block) projection.blockBreak();
    }
  };
  read(dom);
  // A live answer may draw a slot before its link is written to Matrix.
  remaining?.forEach(([title]) => addBlock(title));
  return projection.text();
};

const parseFindHtml = (html: string, options?: TimelineFindEntry['sanitizeOptions']) =>
  parseRenderedHtml(sanitizeCustomHtml(html, options), {});

export const visibleHtmlText = (html: string): string =>
  cachedVisibleBodyText(`p:${html}`, () => projectHtmlText(parseFindHtml(html)));

const visibleBodyText = (
  display: Record<string, unknown>,
  content: Record<string, unknown>,
  agentReply: boolean,
  chronological: boolean,
  { event, sanitizeOptions, canvasTitles }: TimelineFindEntry
): string => {
  const html = getFormattedMessageBody(display);
  const runError = agentReply ? (getAiRunInfo(display) ?? getAiRunInfo(content))?.error : undefined;
  const body = trimReplyFromBody(typeof display.body === 'string' ? display.body : '');
  if (!html) {
    const text = runError ? stripTrailingRunErrorText(body, runError).body : body;
    return agentReply && canvasTitles
      ? [text, ...Array.from(canvasTitles.values(), ([title]) => title)].join(' ')
      : text;
  }
  if (!agentReply && !chronological) return visibleHtmlText(html);
  const question = agentReply
    ? readInteractiveQuestion(content, event.getOriginalContent())
    : undefined;
  const mentionBody = chronological && hasRoomMention(display) ? body : undefined;
  const schemes = chronological ? sanitizeOptions?.additionalAllowedUriSchemes : undefined;
  const roomId = event.getRoomId();
  const project = () => {
    const canonicalDom = parseFindHtml(html, { additionalAllowedUriSchemes: schemes });
    const plan = agentReply
      ? prepareAgentReplyDom({
          canonicalDom,
          runErrorEnabled: true,
          runError,
          question,
          canvases: roomId && canvasTitles ? { roomId, ids: canvasTitles } : undefined,
        })
      : undefined;
    const nodes = plan?.nodes ?? canonicalDom;
    // Only inline slots show question text. The appended fallback card is controls-only.
    return projectHtmlText(
      chronological ? projectChronologicalMessageDom(nodes, mentionBody) : nodes,
      agentReply ? { questionText: question?.text, canvasTitles } : undefined
    );
  };
  // A placed header can change independently of the reply HTML.
  if (canvasTitles) return project();
  return cachedVisibleBodyText(
    `body:${JSON.stringify([chronological, agentReply, mentionBody, runError, question, schemes])}\0${html}`,
    project
  );
};

export function extractSearchableFields(
  entry: TimelineFindEntry,
  mx?: MatrixClient
): SearchableField[] {
  const { event, timelineSet, senderName, voiceTranscript, chronologicalRoom } = entry;
  if (
    event.isRedacted() ||
    !matchesEnum(event.getType(), EventType.RoomMessage) ||
    event.isRelation(RelationType.Replace) ||
    event.isRelation(RelationType.Annotation)
  )
    return [];

  if (entry.historicalActivityBody !== undefined)
    return [{ field: 'body', text: entry.historicalActivityBody }];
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
  const fromAgent = isTrustedMindroomAgent(
    event.getSender(),
    mx?.getUserId(),
    mx?.getRoom?.(event.getRoomId())
  );
  const sidecar = getRenderableLongTextSource(content, fromAgent, event);
  const msgType = typeof content.msgtype === 'string' ? content.msgtype : '';
  const isText = TEXT_MSGTYPES.has(msgType);
  const isMedia = MEDIA_TYPES.has(msgType);
  if (sidecar || isText || isMedia || matchesEnum(msgType, MsgType.Location)) {
    // Hydration replaces the preview. Read the same in-memory content as the renderer without
    // downloading a sidecar just to search it (or counting the preview twice).
    const display = sidecar
      ? sanitizeContentForSender(
          (mx && getCachedLongTextContent(sidecar, mx)) ?? sidecar.previewContent,
          event.getSender(),
          fromAgent
        )
      : fromAgent && isText
        ? withTextBodyHtmlFallback(content, fromAgent)
        : content;
    const body = visibleBodyText(
      display,
      content,
      fromAgent && (!!sidecar || isText),
      !!chronologicalRoom && (!!sidecar || isText),
      entry
    );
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

const escapeFindTerm = (term: string): string => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A literal Unicode case-insensitive search for both the index and the rendered text. */
export const timelineFindPattern = (query: string): RegExp | undefined =>
  query.trim() ? new RegExp(escapeFindTerm(query), 'giu') : undefined;

export const timelineFindTermsPattern = (terms: readonly string[]): RegExp | undefined => {
  const alternatives = [...new Set(terms.filter((term) => term.trim()))]
    .sort((a, b) => b.length - a.length)
    .map(escapeFindTerm);
  return alternatives.length ? new RegExp(alternatives.join('|'), 'giu') : undefined;
};

export function prepareTimelineFindEntries(
  entries: readonly TimelineFindEntry[],
  mx?: MatrixClient
): PreparedTimelineFindEntry[] {
  const prepared: PreparedTimelineFindEntry[] = [];
  for (const entry of entries) {
    const eventId = entry.event.getId();
    if (eventId) prepared.push({ eventId, fields: extractSearchableFields(entry, mx) });
  }
  return prepared;
}

export function matchTimelineFindEntries(
  entries: readonly PreparedTimelineFindEntry[],
  rawQuery: string
): TimelineFindOccurrence[] {
  const pattern = timelineFindPattern(rawQuery);
  if (!pattern) return [];
  const occurrences: TimelineFindOccurrence[] = [];
  for (const { eventId, fields } of entries) {
    let occurrenceInEvent = 0;
    for (const { field, text } of fields) {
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

export function buildTimelineFindIndex(
  entries: readonly TimelineFindEntry[],
  rawQuery: string,
  mx?: MatrixClient
): TimelineFindOccurrence[] {
  return matchTimelineFindEntries(prepareTimelineFindEntries(entries, mx), rawQuery);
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
