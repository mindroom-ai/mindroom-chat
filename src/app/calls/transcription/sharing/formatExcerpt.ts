import type { TFunction } from 'i18next';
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
import { stripBidiControls } from '../../../rich-text/linkDestination';
import { renderComposerMarkdown } from '../../../rich-text/markdown/composerMarkdown';
import { getOrderedSelectedTurns, type ExcerptDraft } from './segments';

export type ExcerptContent = {
  msgtype: 'm.text';
  body: string;
  format: 'org.matrix.custom.html';
  formatted_body: string;
  'm.mentions': Record<string, never>;
};

const LATIN_WORD = String.raw`\p{Script=Latin}\p{N}`;
const ID_START = String.raw`(?<![${LATIN_WORD}.%+$@-])`;
const LOCALPART_CHARS = String.raw`\p{L}\p{N}._=+/'(),;-`;
const ALIAS_LOCALPART = String.raw`[&${LOCALPART_CHARS}]{1,255}`;
const HOST_LABEL = String.raw`[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?`;
const SINGLE_HOST = String.raw`[a-z](?:[a-z\d-]{0,61}[a-z\d])?`;
const SINGLE_SERVER = new RegExp(String.raw`^[!#][^:]+:(${SINGLE_HOST})(?::\d{1,5})?$`, 'iu');
const QUALIFIED_HOST = String.raw`(?:\[[\da-f.]*:[\da-f:.]*\]|localhost|${HOST_LABEL}(?:\.${HOST_LABEL})+)`;
const QUALIFIED_SERVER = new RegExp(String.raw`^${QUALIFIED_HOST}(?::\d{1,5})?$`, 'iu');
const OPAQUE_ID = String.raw`(?:![A-Za-z0-9_-]{43}|\$[A-Za-z0-9+/_-]{43})(?![${LATIN_WORD}%+/-])`;
const HTTP_START = String.raw`https?(?:://|%3a%2f%2f)`;
const MATRIX_TO = String.raw`(?:www\.)?matrix\.to`;
const MATRIX_PATH = String.raw`(?:[/?#]|%2f|%23|%3f)`;
const CJK_PUNCTUATION = String.raw`\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65`;
const PROSE_BREAK = String.raw`[()[\]{}\s<>"\x60\u00ab\u00bb\u2013\u2014\u2018\u2019\u201c\u201d${CJK_PUNCTUATION}]`;
const MATRIX_TO_START = String.raw`${MATRIX_TO}(?=${MATRIX_PATH}|${PROSE_BREAK}|[',;:!?]|\.(?![\p{L}\p{N}])|$)`;
const MATRIX_URI_START = String.raw`matrix(?::|%3a)(?:u|user|r|room|roomid)(?:/|%2f)`;
const LINK_START = new RegExp(
  String.raw`(?<![${LATIN_WORD}.@-])(?:(?<matrixLink>(?<bareHost>${MATRIX_TO_START}(?!${MATRIX_PATH}))|(?:${HTTP_START})?${MATRIX_TO_START}|${MATRIX_URI_START})|${HTTP_START})`,
  'giu'
);
const ADDRESS_START = new RegExp(`${ID_START}(?:[@!#$]|%40|%21|%23|%24)`, 'giu');
// Do not scan the rest of a comma-joined link list. A bare matrix.to can be a routing host.
const LINK_BREAK = new RegExp(
  `${PROSE_BREAK}|[,;](?=${HTTP_START}|${MATRIX_URI_START}|${MATRIX_TO}${MATRIX_PATH})`,
  'giu'
);
const ADDRESS_BREAK = new RegExp(`${PROSE_BREAK}|[,;!?*~]`, 'gu');
const TRAILING_PROSE = /[.,;:!?']/u;
const BRACKETS: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

const EMAIL =
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}]+(?:[._%+-][\p{L}\p{N}]+)*@[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)+/u;
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const decodeAddress = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

const ENCODED_LINK = /^(?:https?|matrix)%3a/iu;

// Keep balanced punctuation in a link, but stop at a bracket that belongs to the prose.
const tokenEnd = (text: string, start: number, breakAt: RegExp): number => {
  breakAt.lastIndex = start;
  const closing: string[] = [];
  let marker = breakAt.exec(text);
  for (; marker; marker = breakAt.exec(text)) {
    const char = marker[0];
    const closer = BRACKETS[char];
    if (closer) closing.push(closer);
    else if (closing.pop() !== char) break;
  }
  let end = marker?.index ?? text.length;
  while (end > start && TRAILING_PROSE.test(text.charAt(end - 1))) end -= 1;
  return end;
};

const redactTokens = (
  text: string,
  starts: RegExp,
  scanEnd: (text: string, matchEnd: number, match: RegExpExecArray) => number,
  replacement: string,
  classify: (token: string, match: RegExpExecArray) => [length: number, redact: boolean]
): string => {
  const tokens = new RegExp(starts);
  let result = '';
  let cursor = 0;
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const start = match.index;
    const [length, redact] = classify(
      text.slice(start, scanEnd(text, tokens.lastIndex, match)),
      match
    );
    const end = start + length;
    tokens.lastIndex = end;
    if (redact) {
      result += text.slice(cursor, start) + replacement;
      cursor = end;
    }
  }
  return result + text.slice(cursor);
};

const addressRedactor = (room: Room) => {
  const altAliases: unknown = getStateEvent(room, EventType.RoomCanonicalAlias)?.getContent()
    .alt_aliases;
  const aliases: unknown[] = Array.isArray(altAliases) ? altAliases : [];
  const addresses = [room.roomId, room.getCanonicalAlias(), ...aliases]
    .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    .sort((a, b) => b.length - a.length);
  // Single-label aliases need a known homeserver to distinguish them from spoken tags.
  const hosts = [...new Set(addresses.flatMap((id) => id.match(SINGLE_SERVER)?.slice(1) ?? []))];
  const knownAlias = hosts.length ? `|#${ALIAS_LOCALPART}:(?:${hosts.join('|')})` : '';
  const serverId = String.raw`(?:#${ALIAS_LOCALPART}:${QUALIFIED_HOST}|[@!$][${LOCALPART_CHARS}]{1,255}:(?:${QUALIFIED_HOST}|${SINGLE_HOST})${knownAlias})(?::\d{1,5})?(?![${LATIN_WORD}%@-]|\.[${LATIN_WORD}-]|:\d)`;
  const sourceId = addresses.length
    ? String.raw`|(?:${addresses.map(escapeRegex).join('|')})(?![${LATIN_WORD}@-])`
    : '';
  const matrixId = new RegExp(`${ID_START}(?:${serverId}|${OPAQUE_ID}${sourceId})`, 'giu');
  const matchAddress = (id: string) => (addresses.includes(id) ? id : id.match(matrixId)?.[0]);
  const isMatrixAddress = (text: string) => {
    const id = decodeAddress(text);
    return matchAddress(id) === id;
  };

  const linkLength = (token: string): number => {
    const separators = /[,;]/gu;
    const first = separators.exec(token);
    if (!first) return token.length;
    // Only raw punctuation can end a whole encoded link.
    if (ENCODED_LINK.test(token)) return first.index;

    const queryStart = token.indexOf('?');
    if (queryStart < 0 || first.index < queryStart) {
      const path = token.slice(0, queryStart < 0 ? undefined : queryStart);
      const aliasStart = /^matrix:(?:r|room)\//iu.exec(path)?.[0].length;
      for (const { 0: segment, index } of path.matchAll(/[^/]+/gu)) {
        separators.lastIndex = 0;
        const delimiter = separators.exec(segment)?.index;
        if (delimiter === undefined) continue;
        // An alias can contain punctuation before its server and still be followed by prose.
        const colon = segment.search(/:|%3a/iu);
        if (colon <= delimiter) return index + delimiter;
        separators.lastIndex = colon + 1;
        const end = separators.exec(segment)?.index ?? segment.length;
        const sigil = index === aliasStart ? '#' : '';
        if (!isMatrixAddress(sigil + segment.slice(0, end))) return index + delimiter;
        if (end < segment.length) return index + end;
      }
    }

    if (queryStart < 0) return token.length;
    const semicolon = token.indexOf(';', queryStart);
    const queryEnd = semicolon < 0 ? token.length : semicolon;
    let paramStart = queryStart + 1;
    for (const param of token.slice(paramStart, queryEnd).split(/[&#]/u)) {
      let comma = param.indexOf(',');
      if (comma >= 0 && !param.startsWith('viaServers=')) return paramStart + comma;
      while (comma >= 0) {
        const next = param.indexOf(',', comma + 1);
        const server = param.slice(comma + 1, next < 0 ? undefined : next);
        if (!QUALIFIED_SERVER.test(decodeAddress(server))) return paramStart + comma;
        comma = next;
      }
      paramStart += param.length + 1;
    }
    return queryEnd;
  };

  return (text: string, replacement: string) => {
    // Redact the whole URL, including thread/event IDs and routing parameters. Classify
    // decoded path segments so both Copy Link and section/space routes are covered.
    const withoutLinks = redactTokens(
      text,
      LINK_START,
      // A standalone host ends here. Do not rescan a comma-joined run of bare hosts.
      (value, matchEnd, match) =>
        match.groups?.bareHost ? matchEnd : tokenEnd(value, matchEnd, LINK_BREAK),
      replacement,
      (token, match) => {
        const length = linkLength(token);
        if (match.groups?.matrixLink) return [length, true];
        const url = token.slice(0, length);
        const link = ENCODED_LINK.test(url) ? decodeAddress(url) : url;
        return [
          length,
          testMatrixTo(link, { allowExtraParams: true }) ||
            link.split(/[/?]/).slice(3).some(isMatrixAddress),
        ];
      }
    );
    const withoutEncodedAddresses = redactTokens(
      withoutLinks,
      ADDRESS_START,
      (value, matchEnd) => tokenEnd(value, matchEnd, ADDRESS_BREAK),
      replacement,
      (token) => {
        if (!token.includes('%')) return [token.length, false];
        const id = decodeAddress(token);
        const address = matchAddress(id);
        if (!address || !id.startsWith(address)) return [token.length, false];
        // Preserve trailing prose or underscores only if they were literal in the input.
        const suffix = id.slice(address.length);
        return token.endsWith(suffix)
          ? [token.length - suffix.length, true]
          : [token.length, false];
      }
    );
    return withoutEncodedAddresses.replace(matrixId, replacement);
  };
};

const roomNameRedactor = (room: Room, replacement: string) => {
  // A generated room title can be a participant's name, especially in DMs. Only redact the
  // actual title from state. Single-word titles keep their casing so Design does not eat "design".
  const name: unknown = getStateEvent(room, EventType.RoomName)?.getContent().name;
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) return (text: string) => text;
  const pattern = new RegExp(
    String.raw`(${EMAIL.source})|(?<![${LATIN_WORD}])${escapeRegex(trimmed).replace(/\s+/gu, '\\s+')}(?![${LATIN_WORD}])`,
    /\s/u.test(trimmed) ? 'giu' : 'gu'
  );
  return (text: string) =>
    text.replace(pattern, (_, email: string | undefined) => email ?? replacement);
};

/** The room's speaker name without a disambiguating ID, or just the sender's localpart. */
export const excerptSpeakerResolver = (
  t: TFunction,
  sourceRoom: Room,
  redact = addressRedactor(sourceRoom)
) => {
  const names = new Map<string, string>();
  return (sender: string): string => {
    const cached = names.get(sender);
    if (cached !== undefined) return cached;
    const raw = getMemberDisplayName(sourceRoom, sender) ?? '';
    const shown = withoutNameDisguises(splitUserIdSuffix(raw, sender)[0]) ?? '';
    const name =
      redact(shown, '').trim() ||
      redact(getMxIdLocalPart(sender) ?? '', '').trim() ||
      t('featureUi.transcriptSharing.unnamedSpeaker');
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
    .replace(/^([ \t]*\d{1,9})\.(?=[ \t])/gm, '$1\\.');

export const formatExcerpt = (
  t: TFunction,
  sourceRoom: Room,
  transcript: CallTranscript,
  draft: Pick<ExcerptDraft, 'title' | 'note' | 'selectedIndices'>,
  language = 'en'
): ExcerptContent => {
  const redactAddress = addressRedactor(sourceRoom);
  const redacted = t('featureUi.transcriptSharing.redacted');
  const redactName = roomNameRedactor(sourceRoom, redacted);
  const literal = (text: string) => literalMarkdown(redactName(redactAddress(text, redacted)));
  const speaker = excerptSpeakerResolver(t, sourceRoom, redactAddress);
  const title =
    literal(draft.title.trim().replace(/\s+/g, ' ')) ||
    literalMarkdown(t('featureUi.transcriptSharing.defaultTitle'));
  // The timeline exposes bidi controls in messages as visible code points. Omit the translation's
  // isolates from this generated line, but leave the user's note and transcript text alone.
  const duration = stripBidiControls(
    t('featureUi.transcriptSharing.duration', {
      duration: formatCallDuration(transcript.durationSeconds, language),
    })
  );
  const note = literal(draft.note.trim());
  const turns = getOrderedSelectedTurns(transcript.turns, draft.selectedIndices).map((turn) => {
    const time =
      turn.offsetSeconds === undefined ? '' : ` (${formatCallOffset(turn.offsetSeconds)})`;
    return `**${literalMarkdown(redactName(speaker(turn.sender)))}${time}:** ${literal(turn.text)}`;
  });
  const body = [`### ${title}`, literalMarkdown(duration), ...(note ? [note] : []), ...turns].join(
    '\n\n'
  );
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
