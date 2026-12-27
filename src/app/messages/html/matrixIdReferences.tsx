import { Fragment, type JSX, type MouseEventHandler } from 'react';
import {
  EventType,
  RelationType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isStrictMatrixServerName, MATRIX_SERVER_NAME_PATTERN } from '../../lib/matrixIds';
import { getMatrixToRoom, getMatrixToRoomEvent } from '../../matrix/matrix-to';
import { isJoinedRoom } from '../../navigation/routeVisibility';

export type MatrixReferenceContext = {
  client: MatrixClient;
  roomId?: string;
  handleMentionClick?: MouseEventHandler<HTMLElement>;
};

export type MatrixReferenceOptions = { exactMessage?: boolean; fallbackText?: string };

type StyledText = (string | JSX.Element)[];

// Only complete prose tokens. Use one-character lookbehind (also supported by JavaScriptCore).
// eslint-disable-next-line no-control-regex -- Matrix localparts cannot contain ASCII controls.
const LOCALPART = /[^:\s\u0000-\u001f\u007f\uD800-\uDFFF]+/u.source;
const ROOM = `!${LOCALPART}:${MATRIX_SERVER_NAME_PATTERN}`;
const EVENT = String.raw`\$(?:${LOCALPART}:${MATRIX_SERVER_NAME_PATTERN}|[A-Za-z0-9_-]{16,})`;
const TOKEN_END = String.raw`(?=$|[\s)\]}"'”’!?、。！？،؛؟]|[.,;:](?=$|[\s)\]}"'”’]))`;
// The closing parenthesis already delimits a pair, even before a run of prose punctuation.
const PAIR = String.raw`\s*\(\s*[Rr][Oo][Oo][Mm]\s+(?<target>${ROOM})\s*\)(?=$|[\s)\]}"'”’!?、。！？،؛؟.,;:…])`;
const REFERENCES = new RegExp(
  String.raw`(?<![^\s([{"'“‘])(?:(?<event>${EVENT})(?:${PAIR}|${TOKEN_END})|(?<room>${ROOM})${TOKEN_END})`,
  'gu'
);

const hasStrictServer = (id: string) => {
  const colon = id.indexOf(':');
  return colon === -1 || isStrictMatrixServerName(id.slice(colon + 1));
};

export const isUnavailableReference = (room: Room, eventId: string, event?: MatrixEvent) =>
  room.redactedBundledEdits?.has(eventId) ||
  event?.isRedacted?.() ||
  event?.getType?.() === EventType.Reaction ||
  event?.getRelation?.()?.rel_type === RelationType.Replace;

/** Matches pairs before standalone tokens; all lookups stay in the named or source room. */
export const renderMatrixIdReferences = (
  source: string,
  start: number,
  end: number,
  renderText: (start: number, end: number) => StyledText,
  { client, roomId }: MatrixReferenceContext,
  renderMention: (href: string, options?: MatrixReferenceOptions) => JSX.Element | undefined
): StyledText => {
  const parts: StyledText = [];
  const contextStart = Math.max(0, start - 1);
  let cursor = start;
  for (const match of source.slice(contextStart, end + 2).matchAll(REFERENCES)) {
    const index = contextStart + match.index;
    const next = index + match[0].length;
    if (index < start || next > end) continue;
    const { event, target, room } = match.groups!;
    const destination = target ?? room ?? roomId;
    if (!destination || !hasStrictServer(destination) || (event && !hasStrictServer(event)))
      continue;
    const joined = client.getRoom?.(destination);
    if (!joined || !isJoinedRoom(joined)) continue;

    let pill: JSX.Element | undefined;
    if (event) {
      const thread = joined.getThread?.(event);
      const indexed = joined.findEventById?.(event) ?? thread?.rootEvent;
      // A rejected pair stays whole; only explicit pairs can name an unloaded event.
      if (isUnavailableReference(joined, event, indexed) || (!target && !thread && !indexed))
        continue;
      pill = renderMention(getMatrixToRoomEvent(destination, event), {
        exactMessage: true,
        fallbackText: match[0],
      });
    } else {
      pill = renderMention(getMatrixToRoom(destination));
    }
    if (!pill) continue;
    if (index > cursor) parts.push(<Fragment key={cursor}>{renderText(cursor, index)}</Fragment>);
    parts.push(<Fragment key={index}>{pill}</Fragment>);
    cursor = next;
  }
  if (cursor === start) return renderText(start, end);
  if (cursor < end) parts.push(<Fragment key={cursor}>{renderText(cursor, end)}</Fragment>);
  return parts;
};
