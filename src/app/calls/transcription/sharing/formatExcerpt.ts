import { EventType, type Room } from 'matrix-js-sdk';
import { getClientConfig } from '../../../config/useClientConfig';
import { getMxIdLocalPart } from '../../../lib/matrixIds';
import { formatCallDuration, formatCallOffset } from '../../../lib/time';
import { testMatrixTo } from '../../../matrix/matrix-to';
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

const ID_START = String.raw`(?<![\p{L}\p{N}.%+$@-])`;
const ID_LOCALPART = String.raw`[\p{L}\p{N}._=+/'(),-]{1,255}`;
const HOST_LABEL = String.raw`[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?`;
const QUALIFIED_HOST = String.raw`(?:\[[\da-f.]*:[\da-f:.]*\]|localhost|${HOST_LABEL}(?:\.${HOST_LABEL})+)`;
const SERVER_NAME = new RegExp(
  String.raw`^(?:${QUALIFIED_HOST}|${HOST_LABEL})(?::\d{1,5})?$`,
  'iu'
);
// Accept single-label hosts for users, rooms and legacy events, but not spoken tags or prices.
const MATRIX_ID = new RegExp(
  String.raw`${ID_START}(?:[@!#$]${ID_LOCALPART}:${QUALIFIED_HOST}|[@!$]${ID_LOCALPART}:(?!\d+(?![a-z\d-]))${HOST_LABEL})(?::\d{1,5})?(?![\p{L}\p{N}%@-]|\.[\p{L}\p{N}-]|:\d)`,
  'giu'
);
const OPAQUE_ID = new RegExp(
  String.raw`${ID_START}(?:![A-Za-z0-9_-]{43}|\$[A-Za-z0-9+/_-]{43})(?![\p{L}\p{N}%+/-])`,
  'gu'
);
const HTTP_START = String.raw`https?(?:://|%3a%2f%2f)`;
const MATRIX_TO_START =
  /(?:www\.)?matrix\.to(?=[/?#\s<>()[\]{}"'`,;:!?\u2013\u2014\u2018\u2019\u201c\u201d]|%2f|%23|%3f|\.(?![\p{L}\p{N}])|$)/u;
const MATRIX_URI_START = /matrix(?::|%3a)(?:u|user|r|room|roomid)(?:\/|%2f)/u;
const LINK_START = new RegExp(
  String.raw`(?<![\p{L}\p{N}.@-])(?:((?:${HTTP_START})?${MATRIX_TO_START.source}|${MATRIX_URI_START.source})|${HTTP_START})`,
  'giu'
);
const ADDRESS_START = new RegExp(`${ID_START}(?:[@!#$]|%40|%21|%23|%24)`, 'giu');
const LINK_BREAK = /[\s<>"`;\u2013\u2014\u2018\u2019\u201c\u201d]/u;
const ADDRESS_BREAK = new RegExp(`${LINK_BREAK.source}|[,!?]`, 'u');
const TRAILING_PROSE = /[.,;:!?']/u;
const BRACKETS: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

const EMAIL =
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}]+(?:[._%+-][\p{L}\p{N}]+)*@[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)+/u;
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const atWordBoundary = (pattern: string): string =>
  `(?<![\\p{L}\\p{N}.%+@-])(?:${pattern})(?![\\p{L}\\p{N}@-])`;

const decodeAddress = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

// Decode a whole encoded URL before splitting it, but keep escapes in ordinary URLs.
const decodeLink = (token: string): string =>
  /^(?:https?|matrix)%3a/iu.test(token) ? decodeAddress(token) : token;

// Keep balanced punctuation in a link, but stop at a bracket that belongs to the prose.
const tokenEnd = (text: string, start: number, breakAt: RegExp): number => {
  const closing: string[] = [];
  let end = start;
  for (; end < text.length; end += 1) {
    const char = text.charAt(end);
    if (breakAt.test(char)) break;
    const closer = BRACKETS[char];
    if (closer) closing.push(closer);
    else if (')]}'.includes(char) && closing.pop() !== char) break;
  }
  while (end > start && TRAILING_PROSE.test(text.charAt(end - 1))) end -= 1;
  return end;
};

const redactTokens = (
  text: string,
  starts: RegExp,
  breakAt: RegExp,
  replacement: string,
  isPrivate: (token: string, match: RegExpExecArray) => boolean,
  tokenLength?: (token: string) => number
): string => {
  const tokens = new RegExp(starts);
  let result = '';
  let cursor = 0;
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const start = match.index;
    const untrimmed = tokenEnd(text, tokens.lastIndex, breakAt);
    const end = tokenLength ? start + tokenLength(text.slice(start, untrimmed)) : untrimmed;
    tokens.lastIndex = end;
    if (isPrivate(text.slice(start, end), match)) {
      result += text.slice(cursor, start) + replacement;
      cursor = end;
    }
  }
  return result + text.slice(cursor);
};

const addressRedactor = (room: Room) => {
  const altAliases: unknown = getStateEvent(room, EventType.RoomCanonicalAlias)?.getContent()
    .alt_aliases;
  const aliases = Array.isArray(altAliases)
    ? altAliases.filter((alias: unknown): alias is string => typeof alias === 'string')
    : [];
  const addresses = [room.roomId, room.getCanonicalAlias(), ...aliases];
  const labels = addresses
    .filter((label): label is string => typeof label === 'string' && label.trim() !== '')
    .sort((a, b) => b.length - a.length)
    .map(escapeRegex);
  const source = new RegExp(atWordBoundary(labels.join('|')), 'giu');
  const isMatrixAddress = (text: string) => {
    const id = decodeAddress(text);
    return (
      addresses.includes(id) || id.match(MATRIX_ID)?.[0] === id || id.match(OPAQUE_ID)?.[0] === id
    );
  };

  const linkLength = (token: string): number => {
    const link = decodeLink(token);
    // When decoding changed the length, trim at the original comma offset.
    const rawCommas = /,|%2c/giu;
    for (const { index } of link.matchAll(/,/gu)) {
      const end = link === token ? index : (rawCommas.exec(token)?.index ?? token.length);
      const before = link.slice(0, index);
      const after = link.slice(index + 1);
      if (before.includes('?')) {
        const server = decodeAddress(after.split(/[,&#]|%2c/iu, 1)[0] ?? '');
        if (!/^[^?]*\?(?:[^#]*&)?viaServers=[^&#]*$/u.test(before) || !SERVER_NAME.test(server))
          return end;
      } else {
        const path = before.replace(/^matrix:(?:r|room)\//iu, '#');
        const segment = path.slice(path.lastIndexOf('/') + 1);
        const combined = decodeAddress(`${segment},${after.split(/[/?]/u, 1)[0] ?? ''}`);
        // The first comma after the server starts prose, not part of the address.
        const address = /^[^:]+:[^,]*/u.exec(combined)?.[0] ?? combined;
        if (isMatrixAddress(segment) || !isMatrixAddress(address)) return end;
      }
    }
    return token.length;
  };

  return (text: string, replacement: string) => {
    // Redact the whole URL, including thread/event IDs and routing parameters. Classify
    // decoded path segments so both Copy Link and section/space routes are covered.
    const withoutLinks = redactTokens(
      text,
      LINK_START,
      LINK_BREAK,
      replacement,
      (token, [, matrixLink]) => {
        if (matrixLink !== undefined) return true;
        const link = decodeLink(token);
        return (
          testMatrixTo(link, { allowExtraParams: true }) ||
          link.split(/[/?]/).slice(3).some(isMatrixAddress)
        );
      },
      linkLength
    );
    return redactTokens(
      withoutLinks,
      ADDRESS_START,
      ADDRESS_BREAK,
      replacement,
      (token) => token.includes('%') && isMatrixAddress(token)
    )
      .replace(MATRIX_ID, replacement)
      .replace(OPAQUE_ID, replacement)
      .replace(source, replacement);
  };
};

const roomNameRedactor = (room: Room) => {
  // A generated room title can be a participant's name, especially in DMs. Only redact the
  // actual title from state, with its original casing so e.g. Design does not eat "design".
  const name: unknown = getStateEvent(room, EventType.RoomName)?.getContent().name;
  if (typeof name !== 'string' || !name.trim()) return (text: string) => text;
  const pattern = new RegExp(`(${EMAIL.source})|${atWordBoundary(escapeRegex(name.trim()))}`, 'gu');
  return (text: string) =>
    text.replace(pattern, (_, email: string | undefined) => email ?? s.redacted);
};

/** The room's speaker name without a disambiguating ID, or just the sender's localpart. */
export const excerptSpeakerResolver = (sourceRoom: Room) => {
  const redact = addressRedactor(sourceRoom);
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
const INLINE_LITERAL = new RegExp(`(${EMAIL.source})|${/[\\`*_{}[\]()<>#|~^$&]/u.source}`, 'gu');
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
  const redactAddress = addressRedactor(sourceRoom);
  const redactName = roomNameRedactor(sourceRoom);
  const literal = (text: string) => literalMarkdown(redactName(redactAddress(text, s.redacted)));
  const speaker = excerptSpeakerResolver(sourceRoom);
  const title = literal(draft.title.trim().replace(/\s+/g, ' ')) || s.defaultTitle;
  const note = literal(draft.note.trim());
  const turns = getOrderedSelectedTurns(transcript.turns, draft.selectedIndices).map((turn) => {
    const time =
      turn.offsetSeconds === undefined ? '' : ` (${formatCallOffset(turn.offsetSeconds)})`;
    return `**${literalMarkdown(redactName(speaker(turn.sender)))}${time}:** ${literal(turn.text)}`;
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
