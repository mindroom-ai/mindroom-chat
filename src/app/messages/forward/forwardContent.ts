import { EventType, RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import { getMimeTypeBase } from '../../lib/mimeTypes';
import {
  contentBytes,
  getLongTextSource,
  hasLongTextMetadata,
  MAX_EVENT_CONTENT_BYTES,
} from '../../matrix/protocol/longText';
import { getEditedEvent, getLatestMessageContent, trimReplyFromBody } from '../../matrix/room';
import { MEDIA_SPOILER_PROPERTY } from '../../matrix/send/msgContent';
import {
  customHtmlSanitizerPolicy,
  sanitizeComposedHtml,
  sanitizeCustomHtml,
} from '../../rich-text/sanitize';
import { scanForwardToolMarkerLines, stripToolMarkerLines } from '../messageCopyText';
import type { forwardStrings } from './strings';

const TEXT = ['m.text', 'm.notice', 'm.emote'] as const;
const MEDIA = ['m.image', 'm.file', 'm.video', 'm.audio'] as const;
type TextType = (typeof TEXT)[number];
type MediaType = (typeof MEDIA)[number];
const listed = <T extends string>(types: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && types.some((type) => type === value);

export class ForwardError extends Error {
  constructor(readonly code: keyof typeof forwardStrings) {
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
const htmlBlockStart = new RegExp(`<${blockTagName}`, 'i');
// Capture the quoted attributes too. A missing suffix is an ambiguous opening tag.
const plainBlockTag = new RegExp(
  String.raw`<(\/?)${blockTagName}((?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>)?`,
  'gi'
);

const stripPlainBlocks = (body: string): string => {
  const open: string[] = [];
  const counts = new Map<string, number>();
  let offset = 0;
  let visible = '';
  for (const { index, 0: token, 1: closing, 2: name, 3: suffix } of body.matchAll(plainBlockTag)) {
    const tag = name!.toLowerCase();
    if (!closing) {
      if (open.length === 0) visible += body.slice(offset, index);
      if (!suffix) return visible;
      open.push(tag);
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    } else if (suffix?.trim() === '>' && counts.has(tag)) {
      // Repair nesting by closing any still-open descendants of the matching ancestor.
      let inner: string;
      do {
        inner = open.pop()!;
        const count = counts.get(inner)! - 1;
        if (count) counts.set(inner, count);
        else counts.delete(inner);
      } while (inner !== tag);
      if (open.length === 0) offset = index + token.length;
    }
  }
  return open.length ? visible : visible + body.slice(offset);
};

const stripHtmlBlocks = (html: string): string => {
  if (!htmlBlockStart.test(html)) return html;
  const template = document.createElement('template');
  // Start from the HTML the source renderer sees, keeping internal tags until subtree removal.
  template.innerHTML = sanitizeCustomHtml(html);
  template.content.querySelectorAll(blockTags.join(',')).forEach((block) => block.remove());
  return template.innerHTML;
};

const escapeNote = (note: string): string =>
  note
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/\r\n?|\n/g, '<br>');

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

/** Rebuild only display content. Transport and destination relations are added separately. */
type ForwardContent = Record<string, unknown> & {
  body: string;
  msgtype: TextType | MediaType;
  info?: Record<string, unknown>;
};

export function buildForwardContent(
  source: ForwardSource,
  {
    note = '',
    sourceEncrypted,
    hydrated,
    toolRows = false,
  }: {
    note?: string;
    sourceEncrypted: boolean;
    hydrated?: Record<string, unknown>;
    toolRows?: boolean;
  }
): ForwardContent {
  const caption = note.trim();
  const original = source.content;
  const content: ForwardContent = {
    msgtype: source.msgtype,
    body: '',
    'm.mentions': {},
    'io.mindroom.exact_mentions': true,
  };
  if (source.kind === 'media') {
    const body = stripReply(original, source.hasReply);
    const existingFilename = text(original.filename);
    const hasExistingCaption =
      existingFilename.length > 0 && body.length > 0 && body !== existingFilename;
    const filename = existingFilename || (caption ? body : '');
    content.body = caption ? (hasExistingCaption ? `${caption}\n\n${body}` : caption) : body;
    if (filename) content.filename = filename;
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
    let html = display.format === 'org.matrix.custom.html' ? text(display.formatted_body) : '';
    if (toolRows) {
      body = stripPlainBlocks(body);
      html = stripHtmlBlocks(html);
      // Forward only message text. Copy can expand a tool-only reply into its private trace.
      const markers = scanForwardToolMarkerLines(body, html || undefined);
      if (markers === 'ambiguous') throw new ForwardError('unresolvedToolRows');
      if (markers) {
        body = stripToolMarkerLines(markers);
        // The old HTML still has tool marker elements and must not be used with rewritten text.
        html = '';
      }
      if (!body.trim()) throw new ForwardError('noShareableText');
    }
    content.body = caption ? `${caption}\n\n${body.replace(/^/gm, '> ')}` : body;
    // A sidecar is forwarded as text, never as its original file or nested content.
    if (html && !source.longText) {
      const formatted = sanitizeComposedHtml(html);
      if (formatted) {
        content.format = 'org.matrix.custom.html';
        content.formatted_body = caption
          ? `<p>${escapeNote(caption)}</p><hr>${formatted}`
          : formatted;
      }
    }
  }
  enforceForwardSize(content);
  return content;
}
