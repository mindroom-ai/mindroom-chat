import { EventType, RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { isRecord } from '../../lib/isRecord';
import { matchesEnum } from '../../lib/matchesEnum';
import { getMimeTypeBase } from '../../lib/mimeTypes';
import {
  contentBytes,
  hasLongTextMetadata,
  MAX_EVENT_CONTENT_BYTES,
} from '../../matrix/protocol/longText';
import { getEditedEvent, getLatestMessageContent, trimReplyFromBody } from '../../matrix/room';
import { sanitizeComposedHtml } from '../../rich-text/sanitize';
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

export type ForwardSource =
  | { kind: 'text'; msgtype: TextType; content: Record<string, unknown>; longText?: boolean }
  | { kind: 'media'; msgtype: MediaType; content: Record<string, unknown> };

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
  const content: Record<string, unknown> = getLatestMessageContent(
    event,
    getEditedEvent(id, event, timeline)
  );
  const { msgtype } = content;
  if (
    (listed(TEXT, msgtype) || msgtype === 'm.file') &&
    ('io.mindroom.long_text' in content || hasLongTextMetadata(content))
  ) {
    return {
      kind: 'text',
      msgtype: listed(TEXT, msgtype) ? msgtype : 'm.text',
      content,
      longText: true,
    };
  }
  if (typeof content.body !== 'string') return undefined;
  if (listed(TEXT, msgtype)) return { kind: 'text', msgtype, content };
  if (listed(MEDIA, msgtype)) return { kind: 'media', msgtype, content };
  return undefined;
}

export const isEncryptedForwardSource = (
  room: Room,
  event: MatrixEvent,
  source?: ForwardSource
): boolean =>
  room.hasEncryptionStateEvent() ||
  event.isEncrypted() ||
  (source?.kind === 'media' && source.content.file !== undefined);

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const stripBlockTags = (body: string) =>
  body.replace(/<(think|debug|system|plan|analysis|research)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
const escapeNote = (note: string): string =>
  note
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/\r\n?|\n/g, '<br>');

function stripReply(content: Record<string, unknown>): string {
  const body = text(content.body);
  // The shared helper expects LF. Keep the original line endings when there is no fallback.
  const normalized = body.startsWith('> <') ? body.replaceAll('\r\n', '\n') : body;
  const trimmed = trimReplyFromBody(normalized);
  if (trimmed !== normalized) return trimmed;
  // An m.in_reply_to alone does not identify a fallback: ordinary thread messages have one.
  if (
    content.format !== 'org.matrix.custom.html' ||
    !/^\s*<mx-reply(?:\s[^>]*)?>[\s\S]*?<\/mx-reply>/i.test(text(content.formatted_body))
  )
    return body;
  // Some clients omit the sender in the plain-text reply fallback.
  return body.replace(/^(?:> [^\n]*\r?\n)+\r?\n/, '');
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
type ForwardContent = Record<string, unknown> & { body: string; msgtype: TextType | MediaType };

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
  const content: ForwardContent = { msgtype: source.msgtype, body: '', 'm.mentions': {} };
  if (source.kind === 'media') {
    const body = stripReply(original);
    const filename = text(original.filename) || (caption ? body : '');
    content.body = caption || body;
    if (filename) content.filename = filename;
    content.info = allowlistedMediaInfo(original.info);
  } else {
    if (sourceEncrypted) throw new ForwardError('encryptedText');
    if (source.longText && (!hydrated || typeof hydrated.body !== 'string')) {
      throw new ForwardError('longTextUnavailable');
    }
    const display = source.longText && hydrated ? hydrated : original;
    let body = stripReply(display);
    let html = display.format === 'org.matrix.custom.html' ? text(display.formatted_body) : '';
    if (toolRows) {
      body = stripBlockTags(body);
      html = stripBlockTags(html);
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
