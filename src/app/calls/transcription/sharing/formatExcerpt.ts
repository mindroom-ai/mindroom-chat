import { EventType, type Room } from 'matrix-js-sdk';
import { getClientConfig } from '../../../config/useClientConfig';
import { getMxIdLocalPart } from '../../../lib/matrixIds';
import { formatCallDuration, formatCallOffset } from '../../../lib/time';
import type { CallTranscript } from '../../../matrix/protocol/callTranscript';
import { contentBytes, MAX_EVENT_CONTENT_BYTES } from '../../../matrix/protocol/longText';
import {
  getMemberDisplayName,
  getStateEvent,
  splitUserIdSuffix,
  withoutNameDisguises,
} from '../../../matrix/room';
import { renderComposerMarkdown } from '../../../rich-text/markdown/composerMarkdown';
import { getOrderedSelectedTurns, type ExcerptDraft } from './segments';
import { shareStrings as s } from './strings';

export type ExcerptContent = {
  msgtype: 'm.text';
  body: string;
  format: 'org.matrix.custom.html';
  formatted_body: string;
  'm.mentions': Record<string, never>;
};

// Match Matrix tokens at word boundaries, not the @ that separates the parts of an email.
const MATRIX_ID =
  /(?<![\p{L}\p{N}._%+@-])[@!#][^:\s<>()[\]{}"'`,;!?@#]{1,255}:(?:\[[\da-f:.]+\]|[a-z\d-]+(?:\.[a-z\d-]+)*)(?::\d+)?/giu;
const OPAQUE_ROOM_ID = /(?<![\p{L}\p{N}._%+@-])![A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/gu;
const MATRIX_LINK =
  /(?<![\p{L}\p{N}.@-])(?:(?:https?:\/\/)?(?:www\.)?matrix\.to(?=[/?#]|[\s<>()[\]{}"']|$)|matrix:(?:u|user|r|room|roomid)\/)[^\s<>()[\]{}"']*/giu;

const roomRedactor = (room: Room) => {
  const alias: unknown = getStateEvent(room, EventType.RoomCanonicalAlias)?.getContent()
    .alt_aliases;
  const labels = [
    room.roomId,
    room.name,
    room.getCanonicalAlias(),
    ...(Array.isArray(alias) ? alias : []),
  ]
    .filter((label): label is string => typeof label === 'string' && label.trim() !== '')
    .sort((a, b) => b.length - a.length)
    .map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const source = new RegExp(
    `(?<![\\p{L}\\p{N}._%+@-])(?:${labels.join('|')})(?![\\p{L}\\p{N}_@-])`,
    'giu'
  );
  return (text: string, replacement: string) =>
    text
      .replace(MATRIX_LINK, replacement)
      .replace(MATRIX_ID, replacement)
      .replace(OPAQUE_ROOM_ID, replacement)
      .replace(source, replacement);
};

/** The room's speaker name without a disambiguating ID, or just the sender's localpart. */
export const excerptSpeakerResolver = (sourceRoom: Room) => {
  const redact = roomRedactor(sourceRoom);
  const names = new Map<string, string>();
  return (sender: string): string => {
    const cached = names.get(sender);
    if (cached !== undefined) return cached;
    const raw = getMemberDisplayName(sourceRoom, sender) ?? '';
    const shown = withoutNameDisguises(splitUserIdSuffix(raw, sender)[0]) ?? '';
    const name =
      redact(shown, '').trim() ||
      redact(getMxIdLocalPart(sender) ?? '', '').trim() ||
      s.unnamedSpeaker;
    const singleLine = name.replace(/\s+/g, ' ');
    names.set(sender, singleLine);
    return singleLine;
  };
};

// Keep ordinary email addresses intact in the Markdown fallback as well as the HTML.
// Escape the composer's extensions too (math, table separators, spoilers and footnotes).
const INLINE_LITERAL =
  /(?<![\p{L}\p{N}._%+-])([\p{L}\p{N}]+(?:[._%+-][\p{L}\p{N}]+)*@[a-z\d-]+(?:\.[a-z\d-]+)+)|[\\`*_{}[\]()<>#|~^$&]/giu;
const literalMarkdown = (text: string): string =>
  text
    .replace(INLINE_LITERAL, (match, email: string | undefined) => email ?? `\\${match}`)
    // List and setext markers only matter at the start of a line. Keep ordinary prose and emails.
    .replace(/^([ \t]*)([-+=])/gm, '$1\\$2')
    .replace(/^([ \t]*\d{1,9})([.)])(?=[ \t])/gm, '$1\\$2');

export const formatExcerpt = (
  sourceRoom: Room,
  transcript: CallTranscript,
  draft: Pick<ExcerptDraft, 'title' | 'note' | 'selectedIndices'>
): ExcerptContent => {
  const redact = roomRedactor(sourceRoom);
  const literal = (text: string) => literalMarkdown(redact(text, s.redacted));
  const speaker = excerptSpeakerResolver(sourceRoom);
  const title = literal(draft.title.trim().replace(/\s+/g, ' ')) || s.defaultTitle;
  const note = literal(draft.note.trim());
  const turns = getOrderedSelectedTurns(transcript.turns, draft.selectedIndices).map((turn) => {
    const time =
      turn.offsetSeconds === undefined ? '' : ` (${formatCallOffset(turn.offsetSeconds)})`;
    return `**${literalMarkdown(speaker(turn.sender))}${time}:** ${literal(turn.text)}`;
  });
  const body = [
    `### ${title}`,
    s.duration(formatCallDuration(transcript.durationSeconds)),
    ...(note ? [note] : []),
    ...turns,
  ].join('\n\n');
  return {
    msgtype: 'm.text',
    body,
    format: 'org.matrix.custom.html',
    formatted_body: renderComposerMarkdown(
      body,
      getClientConfig()?.messageRendering?.additionalAllowedUriSchemes
    ).trimEnd(),
    'm.mentions': {},
  };
};

export const needsLongTextSidecar = (content: ExcerptContent): boolean =>
  contentBytes(content) > MAX_EVENT_CONTENT_BYTES;
