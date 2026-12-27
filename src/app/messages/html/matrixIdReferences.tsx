import { Fragment, type JSX, type MouseEventHandler } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { isStrictMatrixServerName, MATRIX_SERVER_NAME_PATTERN } from '../../lib/matrixIds';
import { makeMentionCustomProps, RawMatrixReference } from './MessageLinkPill';
import { RoomMention } from './HtmlBlocks.css';
import { ROOM_TOKEN } from './roomMentions';

export type MatrixReferenceContext = {
  client: MatrixClient;
  roomId?: string;
  handleMentionClick?: MouseEventHandler<HTMLElement>;
};

type StyledText = (string | JSX.Element)[];

// Only complete prose tokens. Bound the localpart before checking the full UTF-8 byte length.
// eslint-disable-next-line no-control-regex -- Matrix localparts cannot contain ASCII controls.
const LOCALPART = /[^:\s\u0000-\u001f\u007f\uD800-\uDFFF]{1,252}/u.source;
const ROOM = `!(?:${LOCALPART}:${MATRIX_SERVER_NAME_PATTERN}|[A-Za-z0-9_-]{43})`;
const EVENT = String.raw`\$(?:${LOCALPART}:${MATRIX_SERVER_NAME_PATTERN}|[A-Za-z0-9_-]{16,254})`;
const TOKEN_END = String.raw`(?=$|[\s)\]}"'”’!?、。！？،؛؟]|[.,;:](?=$|[\s)\]}"'”’]))`;
// A pair ends at its closing parenthesis, regardless of what follows.
const PAIR = String.raw`\s*\(\s*[Rr][Oo][Oo][Mm]\s+(?<target>${ROOM})\s*\)`;
const REFERENCES = String.raw`(?<![^\s([{"'“‘])(?:(?<event>${EVENT})(?:${PAIR}|${TOKEN_END})|(?<room>${ROOM})${TOKEN_END})`;
const WITH_REFERENCES = new RegExp(REFERENCES, 'gu');
const WITH_ROOM_MENTIONS = new RegExp(`${REFERENCES}|${ROOM_TOKEN.source}`, 'gu');
const encoder = new TextEncoder();

const validId = (id: string) => {
  const colon = id.indexOf(':');
  return (
    encoder.encode(id).length <= 255 &&
    (colon === -1 || isStrictMatrixServerName(id.slice(colon + 1)))
  );
};

/** One pass over each prose span. URLs, code and math are handled by the caller. */
export const renderProse = (
  source: string,
  start: number,
  end: number,
  renderText: (text: string) => StyledText,
  context?: MatrixReferenceContext,
  roomMention?: boolean
): StyledText => {
  if (!context && !roomMention) return renderText(source.slice(start, end));
  const pattern = context ? (roomMention ? WITH_ROOM_MENTIONS : WITH_REFERENCES) : ROOM_TOKEN;
  const contextStart = Math.max(0, start - 1);
  const parts: StyledText = [];
  let cursor = start;
  for (const match of source.slice(contextStart, end + 2).matchAll(pattern)) {
    const raw = match[0];
    const index = contextStart + match.index;
    const next = index + raw.length;
    if (index < start || next > end) continue;
    const { event, target, room } = match.groups ?? {};
    const destination = target ?? room ?? context?.roomId;
    const pill = raw.startsWith('@') ? (
      <span className={RoomMention} data-room-mention="" dir="ltr">
        {renderText(raw)}
      </span>
    ) : context && destination && validId(destination) && (!event || validId(event)) ? (
      <RawMatrixReference
        client={context.client}
        viewedRoomId={context.roomId}
        roomId={destination}
        eventId={event}
        historical={target !== undefined}
        raw={raw}
        anchorProps={makeMentionCustomProps(context.handleMentionClick)}
      />
    ) : undefined;
    if (!pill) continue;
    if (index > cursor)
      parts.push(<Fragment key={cursor}>{renderText(source.slice(cursor, index))}</Fragment>);
    parts.push(<Fragment key={index}>{pill}</Fragment>);
    cursor = next;
  }
  if (cursor === start) return renderText(source.slice(start, end));
  if (cursor < end)
    parts.push(<Fragment key={cursor}>{renderText(source.slice(cursor, end))}</Fragment>);
  return parts;
};
