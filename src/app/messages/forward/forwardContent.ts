import { isToolApprovalEvent } from '../../matrix/protocol/toolApproval';
import { isTag, isText, type ChildNode } from 'domhandler';
import MarkdownIt from 'markdown-it';
import { EventType, RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { htmlToEditorInput } from '../../editor/input';
import { toPlainText } from '../../editor/output';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import { getMimeTypeBase } from '../../lib/mimeTypes';
import { EDIT_AS_SOURCE_KEY } from '../../matrix/protocol/editAsSource';
import {
  FORWARD_SOURCE_KEY,
  readForwardSourceRef,
  type ForwardSourceRef,
} from '../../matrix/protocol/forwardSource';
import {
  contentBytes,
  getLongTextSource,
  hasLongTextMetadata,
  MAX_EVENT_CONTENT_BYTES,
} from '../../matrix/protocol/longText';
import { getEditedEvent, getLatestMessageContent, trimReplyFromBody } from '../../matrix/room';
import { getMessageRelation } from '../../matrix/send/composeMessageRelation';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import { extractCallout } from '../../rich-text/extractCallout';
import { findInlineMDSpans } from '../../rich-text/markdown/inline/parser';
import { parseHtmlToDom } from '../../rich-text/parseHtml';
import {
  customHtmlSanitizerPolicy,
  sanitizeComposedHtml,
  sanitizeCustomHtml,
} from '../../rich-text/sanitize';
import { parseToolBlockMarker } from '../agent-run/toolRefDom';
import { getFormattedMessageBody, getMediaCaption } from '../content/bodyUrls';
import { scanForwardToolMarkerLines, stripToolMarkerLines } from '../messageCopyText';

const TEXT = ['m.text', 'm.notice', 'm.emote'] as const;
const MEDIA = ['m.image', 'm.file', 'm.video', 'm.audio'] as const;
type TextType = (typeof TEXT)[number];
type MediaType = (typeof MEDIA)[number];
const listed = <T extends string>(types: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && types.some((type) => type === value);

export type ForwardErrorCode =
  | 'agentConfirmationRequired'
  | 'encrypted_to_plaintext'
  | 'encryptedText'
  | 'longTextLoading'
  | 'longTextUnavailable'
  | 'tooLarge'
  | 'mediaTooLarge'
  | 'invalidMedia'
  | 'noShareableText'
  | 'unresolvedToolRows'
  | 'invalidSource'
  | 'invalidTarget'
  | 'inactive'
  | 'busy'
  | 'failed';

export class ForwardError extends Error {
  constructor(readonly code: ForwardErrorCode) {
    super(code);
  }
}

export type ForwardSource = {
  content: Record<string, unknown>;
  hasReply?: boolean;
  encryptedEdit?: boolean;
} & (
  { kind: 'text'; msgtype: TextType; longText?: boolean } | { kind: 'media'; msgtype: MediaType }
);

function hasReplyRelation(content: Record<string, unknown>): boolean {
  const relation = content['m.relates_to'];
  const reply = isRecord(relation) ? relation['m.in_reply_to'] : undefined;
  return isRecord(reply) && typeof reply.event_id === 'string' && reply.event_id.length > 0;
}

export function getForwardSource(room: Room, event: MatrixEvent): ForwardSource | undefined {
  const id = event.getId();
  if (
    !isConfirmedMatrixEventId(id) ||
    event.status ||
    event.isRedacted() ||
    isToolApprovalEvent(event) ||
    event.isDecryptionFailure() ||
    !matchesEnum(event.getType(), EventType.RoomMessage) ||
    event.isState() ||
    event.getRoomId() !== room.roomId ||
    event.isRelation(RelationType.Replace)
  )
    return undefined;
  const root = event.threadRootId;
  const timeline = (root && room.getThread(root)?.timelineSet) || room.getUnfilteredTimelineSet();
  const edited = getEditedEvent(id, event, timeline);
  const content: Record<string, unknown> = getLatestMessageContent(event, edited);
  // Once the SDK applies an edit, getContent() can omit the original reply relation.
  const hasReply =
    hasReplyRelation(event.getContent()) ||
    hasReplyRelation(content) ||
    hasReplyRelation(event.getOriginalContent());
  const { msgtype } = content;
  const shared = { content, hasReply, encryptedEdit: edited?.isEncrypted() };
  if (
    (listed(TEXT, msgtype) || msgtype === 'm.file') &&
    ('io.mindroom.long_text' in content || hasLongTextMetadata(content))
  ) {
    return {
      kind: 'text',
      msgtype: listed(TEXT, msgtype) ? msgtype : 'm.text',
      ...shared,
      longText: true,
    };
  }
  if (typeof content.body !== 'string') return undefined;
  if (listed(TEXT, msgtype)) return { kind: 'text', msgtype, ...shared };
  if (listed(MEDIA, msgtype)) return { kind: 'media', msgtype, ...shared };
  return undefined;
}

/** The event itself, not a replacement, reply fallback or an earlier forward's source. */
export function getForwardSourceRef(
  room: Room,
  event: MatrixEvent,
  sourceIsThreadRoot?: boolean
): ForwardSourceRef {
  const eventId = event.getId();
  // The SDK can place a plain reply in a thread even without an m.thread relation.
  const threadId =
    event.threadRootId ??
    (sourceIsThreadRoot || event.isThreadRoot || (eventId && room.getThread(eventId))
      ? eventId
      : undefined);
  const ref = readForwardSourceRef({
    room_id: room.roomId,
    event_id: eventId,
    thread_root_id: threadId,
  });
  if (!ref) throw new ForwardError('invalidSource');
  return ref;
}

export const isEncryptedForwardSource = (
  room: Room,
  event: MatrixEvent,
  source: ForwardSource | undefined
): boolean => {
  if (room.hasEncryptionStateEvent() || event.isEncrypted() || source?.encryptedEdit === true)
    return true;
  if (!source) return false;
  if (source.kind === 'media') return source.content.file !== undefined;
  if (source.longText !== true) return false;

  const newContent = source.content['m.new_content'];
  // Treat file fields as encrypted even if the sidecar metadata cannot be parsed.
  return (
    source.content.file !== undefined ||
    getLongTextSource(source.content)?.encryptedFile !== undefined ||
    (isRecord(newContent) && newContent.file !== undefined)
  );
};

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const blockTags = customHtmlSanitizerPolicy.allowedTags;
const blockTagName = String.raw`(${blockTags.join('|')})(?=[\s/>]|$)`;
const blockStart = new RegExp(`<${blockTagName}`, 'i');
const plainBlockTag = new RegExp(
  String.raw`<(\/?)${blockTagName}((?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>)`,
  'gi'
);

const markdown = new MarkdownIt('commonmark', { html: false });

const codeRanges = (body: string) => {
  if (!/[`~]/.test(body)) return [];
  const offsets = [0, ...Array.from(body.matchAll(/\r\n?|\n/g), (m) => m.index + m[0].length)];
  // CommonMark reports fence lines even inside nested lists and quotes.
  const fences = markdown
    .parse(body, {})
    .flatMap(({ type, map }) =>
      type === 'fence' && map
        ? [{ start: offsets[map[0]]!, end: offsets[map[1]] ?? body.length }]
        : []
    );
  const inline = body.split(/\r\n?|\n/).flatMap((line, index) => {
    const offset = offsets[index]!;
    return findInlineMDSpans(line, []).map(({ start, end }) => ({
      start: offset + start,
      end: offset + end,
    }));
  });
  return [...fences, ...inline].sort((a, b) => a.start - b.start);
};

const stripPlainBlocks = (body: string): { body: string; unclosed: boolean } => {
  if (!blockStart.test(body)) return { body, unclosed: false };
  const code = codeRanges(body);
  const open: { tag: string; start: number; keep: number }[] = [];
  const counts = new Map<string, number>();
  const blocks: [start: number, end: number][] = [];
  let codeIndex = 0;
  for (const { index, 0: token, 1: closing, 2: name, 3: suffix } of body.matchAll(plainBlockTag)) {
    while ((code[codeIndex]?.end ?? Infinity) <= index) codeIndex += 1;
    if ((code[codeIndex]?.start ?? Infinity) <= index) continue;
    const tag = name!.toLowerCase();
    if (!closing) {
      open.push({ tag, start: index, keep: blocks.length });
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    } else if (suffix!.trim() === '>' && counts.has(tag)) {
      // Repair nesting by closing any still-open descendants of the matching ancestor.
      let block: (typeof open)[number];
      do {
        block = open.pop()!;
        const count = counts.get(block.tag)! - 1;
        if (count) counts.set(block.tag, count);
        else counts.delete(block.tag);
      } while (block.tag !== tag);
      blocks.length = block.keep;
      blocks.push([block.start, index + token.length]);
    }
  }
  let offset = 0;
  let visible = '';
  for (const [start, end] of blocks) {
    visible += body.slice(offset, start);
    offset = end;
  }
  return { body: visible + body.slice(offset), unclosed: open.length > 0 };
};

const stripHtmlBlocks = (html: string): HTMLTemplateElement | undefined => {
  if (!blockStart.test(html)) return undefined;
  const template = document.createElement('template');
  // Start from the HTML the source renderer sees, keeping internal tags until subtree removal.
  template.innerHTML = sanitizeCustomHtml(html);
  const blocks = template.content.querySelectorAll(blockTags.join(','));
  if (!blocks.length) return undefined;
  blocks.forEach((block) => block.remove());
  return template;
};

const fallbackFromHtml = (template: HTMLTemplateElement): string => {
  // Keep inline code delimiters in the plain fallback so tool rows retain their marker syntax.
  template.content.querySelectorAll('code:not(pre code)').forEach((code) => {
    code.replaceWith(`\`${code.textContent}\``);
  });
  return toPlainText(htmlToEditorInput(template.innerHTML));
};

const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/g;
const escapeHtmlText = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const escapeText = (value: string): string => escapeHtmlText(value).replace(LINE_BREAK, '<br>');

const textParagraph = (value: string, quoted = false): string => {
  const useSpan =
    quoted || /\t| {2}|(?:^|[\r\n\u2028\u2029]) | (?=$|[\r\n\u2028\u2029])/.test(value);
  if (!useSpan) return `<p>${escapeText(value)}</p>`;
  // Spans preserve literal text (including alert markers); sibling breaks remain editor lines.
  const lines = value
    .split(LINE_BREAK)
    .map((line) =>
      line ? `<span style="white-space:pre-wrap">${escapeHtmlText(line)}</span>` : ''
    );
  return `<p>${lines.join('<br>')}</p>`;
};

const quoteText = (body: string): string => `> ${body.replace(LINE_BREAK, '$&> ')}`;
const quoteHtml = (html: string): string => `<blockquote>${html}</blockquote>`;

const hasQuoteContent = (nodes: ChildNode[]): boolean =>
  nodes.some((node) => {
    if (isText(node)) return node.data.trim() !== '';
    return (
      isTag(node) &&
      (node.name === 'img' ||
        node.name === 'hr' ||
        !!node.attribs['data-mx-maths']?.trim() ||
        hasQuoteContent(node.children))
    );
  });

/** Retain sender HTML only when every proved marker occupies its own v3-style paragraph. */
const recoverToolQuoteHtml = (
  html: string,
  markerCount: number,
  linkSchemes?: readonly string[]
): string => {
  let dropsImage = false;
  const sanitized = sanitizeCustomHtml(html, {
    additionalAllowedUriSchemes: linkSchemes,
    imageSource: () => {
      dropsImage = true;
      return undefined;
    },
  });
  // Keep the literal image reference instead of silently dropping it from the quote.
  if (dropsImage) return '';
  const template = document.createElement('template');
  template.innerHTML = sanitized;
  const paragraphs = [...template.content.children].filter(
    (node) =>
      node.localName === 'p' && !node.hasAttributes() && parseToolBlockMarker(node.innerHTML)
  );
  if (paragraphs.length !== markerCount) return '';
  paragraphs.forEach((paragraph) => paragraph.remove());

  const formatted = sanitizeComposedHtml(template.innerHTML, linkSchemes).trim();
  const nodes = parseHtmlToDom(formatted);
  // Wrapping a literal [!NOTE] in a blockquote would reinterpret it as an alert.
  return hasQuoteContent(nodes) && !extractCallout(nodes) ? formatted : '';
};

const unquoteText = (body: string): string | undefined => {
  const lines = body.split(LINE_BREAK);
  if (!lines.every((line) => line.startsWith('> '))) return undefined;
  return lines.map((line) => line.slice(2)).join('\n');
};

/** True only when the HTML is the display projection of a plain-text forward. */
export function matchesPlainForwardHtml(body: string, html: string): boolean {
  const rendered = html.trimEnd();
  if (!rendered.endsWith('</p></blockquote>')) return false;
  const quoteStart = rendered.lastIndexOf('<blockquote><p>');
  if (quoteStart < 0) return false;
  const quote = rendered.slice(quoteStart);
  const quoteLineCount = (quote.match(/<br>/g)?.length ?? 0) + 1;
  // Count from the end: the note can contain its own paragraphs or quoted lines.
  const breaks = [...body.matchAll(LINE_BREAK)];
  if (breaks.length < quoteLineCount - 1) return false;
  const boundary = breaks.at(-quoteLineCount);
  const bodyQuoteStart = boundary ? boundary.index + boundary[0].length : 0;
  const plain = unquoteText(body.slice(bodyQuoteStart));
  if (plain === undefined || quoteHtml(textParagraph(plain, true)) !== quote) return false;
  if (quoteStart === 0) return bodyQuoteStart === 0;
  if (bodyQuoteStart < 2 || body.slice(bodyQuoteStart - 2, bodyQuoteStart) !== '\n\n') return false;

  const note = body.slice(0, bodyQuoteStart - 2);
  const quoteNote = rendered.startsWith('<blockquote>');
  const caption = quoteNote ? unquoteText(note) : note;
  if (!caption || caption.trim() !== caption) return false;
  const noteHtml = textParagraph(caption, quoteNote);
  return (quoteNote ? quoteHtml(noteHtml) : noteHtml) === rendered.slice(0, quoteStart);
}

function stripReply(content: Record<string, unknown>, hasReply?: boolean): string {
  const body = text(content.body);
  const hasMxReply =
    content.format === 'org.matrix.custom.html' &&
    /^\s*<mx-reply(?:\s[^>]*)?>[\s\S]*?<\/mx-reply>/i.test(text(content.formatted_body));
  if (!hasReply && !hasMxReply) return body;
  // A thread fallback relation alone is not enough: require the MSC2781 sender prefix.
  if (hasMxReply ? body.startsWith('> <') : /^> <@[^\s>]+:[^\s>]+>/.test(body)) {
    const normalized = body.replaceAll('\r\n', '\n');
    const trimmed = trimReplyFromBody(normalized);
    if (trimmed !== normalized) return trimmed;
  }
  // Some clients omit the sender in the plain-text reply fallback.
  return hasMxReply ? body.replace(/^(?:> ?[^\n]*\r?\n)+\r?\n/, '') : body;
}

export function allowlistedMediaInfo(value: unknown): Record<string, string | number> {
  const info: Record<string, string | number> = {};
  if (!isRecord(value)) return info;
  for (const key of ['size', 'w', 'h', 'duration']) {
    const field = value[key];
    if (typeof field === 'number' && Number.isSafeInteger(field) && field >= 0) info[key] = field;
  }
  if (typeof value.mimetype === 'string') {
    const mime = getMimeTypeBase(value.mimetype);
    if (/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mime)) info.mimetype = mime;
  }
  const blurhash = value['xyz.amorgan.blurhash'];
  if (typeof blurhash === 'string' && /^[\x21-\x7e]{6,166}$/.test(blurhash)) {
    info['xyz.amorgan.blurhash'] = blurhash;
  }
  return info;
}

export function enforceForwardSize(content: object): void {
  if (contentBytes(content) > MAX_EVENT_CONTENT_BYTES) throw new ForwardError('tooLarge');
}

type ForwardContent = Record<string, unknown> & {
  body: string;
  msgtype: TextType | MediaType;
  info?: Record<string, unknown>;
};

/** Rebuild display content and check its size with the destination relation, if any. */
export function prepareForwardContent(
  source: ForwardSource,
  {
    note = '',
    sourceEncrypted,
    hydrated,
    toolRows = false,
    targetThreadRootId,
    sourceRef,
    linkSchemes,
  }: {
    note?: string;
    sourceEncrypted: boolean;
    hydrated?: Record<string, unknown>;
    toolRows?: boolean;
    targetThreadRootId?: string;
    sourceRef?: ForwardSourceRef;
    linkSchemes?: readonly string[];
  }
): { content: ForwardContent; previewBody: string } {
  const caption = note.trim();
  const original = source.content;
  let content: ForwardContent = {
    msgtype: source.msgtype === 'm.notice' ? 'm.text' : source.msgtype,
    body: '',
    'm.mentions': {},
    'io.mindroom.exact_mentions': true,
    ...(sourceRef && { [FORWARD_SOURCE_KEY]: sourceRef }),
  };
  const relation = getMessageRelation(undefined, undefined, targetThreadRootId);
  if (relation) content['m.relates_to'] = relation;
  let previewBody: string;
  if (source.kind === 'media') {
    const existingFilename = text(original.filename);
    const mediaCaption = getMediaCaption(original);
    const rawBody = stripReply(original, source.hasReply);
    const plain = mediaCaption ? stripPlainBlocks(rawBody) : { body: rawBody, unclosed: false };
    const html = mediaCaption ? getFormattedMessageBody(original) : undefined;
    const visibleHtml = html ? stripHtmlBlocks(html) : undefined;
    const formatted = html ? sanitizeComposedHtml(visibleHtml?.innerHTML ?? html) : '';
    // One representation can include collapsed reasoning that the other already removed.
    const rebuild = !!visibleHtml || (!!formatted && (plain.unclosed || plain.body !== rawBody));
    const body =
      (rebuild ? toPlainText(htmlToEditorInput(formatted)) : plain.body) || existingFilename;
    previewBody = body;
    const hasExistingCaption =
      existingFilename.length > 0 && body.length > 0 && body !== existingFilename;
    const filename = existingFilename || (caption ? body : '');
    content.body = caption ? (hasExistingCaption ? `${caption}\n\n${body}` : caption) : body;
    if (filename) content.filename = filename;
    if (hasExistingCaption && formatted) {
      content.format = 'org.matrix.custom.html';
      content.formatted_body = caption ? `<p>${escapeText(caption)}</p>${formatted}` : formatted;
    }
    content.info = allowlistedMediaInfo(original.info);
    if (
      (source.msgtype === 'm.image' || source.msgtype === 'm.video') &&
      original[MEDIA_SPOILER_PROPERTY] === true
    ) {
      content[MEDIA_SPOILER_PROPERTY] = true;
    }
  } else {
    if (sourceEncrypted) throw new ForwardError('encryptedText');
    if (source.longText && (!hydrated || typeof hydrated.body !== 'string')) {
      throw new ForwardError('longTextUnavailable');
    }
    const display = source.longText && hydrated ? hydrated : original;
    let body = stripReply(display, source.hasReply);
    let html = getFormattedMessageBody(display) ?? '';
    let recoveredToolHtml = '';
    // These blocks are collapsed by the renderer regardless of who wrote them.
    const visibleHtml = stripHtmlBlocks(html);
    if (visibleHtml) html = visibleHtml.innerHTML;
    if (toolRows) {
      const plain = stripPlainBlocks(body);
      const needsReasoningCleanup = !!visibleHtml || plain.unclosed || plain.body !== body;
      // If only the HTML identifies what was hidden, use its visible text for the fallback.
      body =
        visibleHtml && (plain.unclosed || plain.body === body)
          ? fallbackFromHtml(visibleHtml)
          : plain.body;
      // Forward only message text. Copy can expand a tool-only reply into its private trace.
      const markers = scanForwardToolMarkerLines(body, html || undefined);
      if (markers === 'ambiguous') throw new ForwardError('unresolvedToolRows');
      if (markers) {
        // Don't compare drafts across representations or recover from HTML used as a fallback.
        if (html && !source.longText && !needsReasoningCleanup) {
          recoveredToolHtml = recoverToolQuoteHtml(
            html,
            markers.toolRefs.filter(Boolean).length,
            linkSchemes
          );
        }
        body = stripToolMarkerLines(markers);
        html = '';
      }
    } else if (visibleHtml) body = fallbackFromHtml(visibleHtml);
    if ((visibleHtml || toolRows) && !body.trim()) throw new ForwardError('noShareableText');
    previewBody = body;
    const quoted = quoteText(body);
    // Forward is not the command composer. Treat command-like tokens in a note as literal too.
    const quoteNote = /(?:^|\s)[!/](?=\S|$)/.test(caption);
    content.body = caption ? `${quoteNote ? quoteText(caption) : caption}\n\n${quoted}` : quoted;
    // A sidecar is forwarded as text, never as its original file or nested content.
    if (!source.longText) {
      const noteHtml = caption ? textParagraph(caption, quoteNote) : '';
      const withQuote = (quote: string) => ({
        ...content,
        format: 'org.matrix.custom.html',
        formatted_body: `${quoteNote ? quoteHtml(noteHtml) : noteHtml}${quoteHtml(quote)}`,
      });
      const editAsSource =
        !!recoveredToolHtml || (!toolRows && original[EDIT_AS_SOURCE_KEY] === true);
      const formatted =
        recoveredToolHtml ||
        (html && sanitizeComposedHtml(html, editAsSource ? linkSchemes : undefined));
      const marked = editAsSource &&
        formatted && {
          ...withQuote(formatted),
          [EDIT_AS_SOURCE_KEY]: true,
        };
      if (marked && contentBytes(marked) <= MAX_EVENT_CONTENT_BYTES) {
        content = marked;
      } else {
        // If the rich quote needs the hint but doesn't fit, fall back to literal or body-only.
        const unmarkedHtml = editAsSource ? '' : formatted;
        const formattedContent = withQuote(unmarkedHtml || textParagraph(body, true));
        if (unmarkedHtml || contentBytes(formattedContent) <= MAX_EVENT_CONTENT_BYTES) {
          content = formattedContent;
        }
      }
    }
  }
  enforceForwardSize(content);
  return { content, previewBody };
}

export const buildForwardContent = (
  ...args: Parameters<typeof prepareForwardContent>
): ForwardContent => prepareForwardContent(...args).content;
