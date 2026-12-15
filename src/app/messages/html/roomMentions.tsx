import { Fragment, type JSX } from 'react';
import { isRecord } from '../../lib/isRecord';
import { RoomMention } from './HtmlBlocks.css';

// Match prose tokens, not e-mail, Matrix IDs, usernames with suffixes or URL components.
export const ROOM_TOKEN =
  /(?<![^\s([{“‘])@(room|all|here)(?=$|[\s)\]}”’!?、。！？]|[.,;:](?=$|\s))/gu;

export const hasRoomMention = (content: Record<string, unknown>): boolean => {
  const mentions = content['m.mentions'];
  return isRecord(mentions) && mentions.room === true;
};

type StyledText = (string | JSX.Element)[];
export const renderRoomMentions = (
  source: string,
  start: number,
  end: number,
  renderText: (text: string) => StyledText
): StyledText => {
  const parts: StyledText = [];
  // The token looks one character back and up to two ahead (punctuation then whitespace).
  const contextStart = Math.max(0, start - 1);
  let cursor = start;
  for (const match of source.slice(contextStart, end + 2).matchAll(ROOM_TOKEN)) {
    const index = contextStart + match.index;
    const next = index + match[0].length;
    if (index < start || next > end) continue;
    if (index > cursor) {
      parts.push(<Fragment key={cursor}>{renderText(source.slice(cursor, index))}</Fragment>);
    }
    parts.push(
      <span key={`room-${index}`} className={RoomMention} data-room-mention="" dir="ltr">
        {renderText(match[0])}
      </span>
    );
    cursor = next;
  }
  if (cursor === start) return renderText(source.slice(start, end));
  if (cursor < end) {
    parts.push(<Fragment key={cursor}>{renderText(source.slice(cursor, end))}</Fragment>);
  }
  return parts;
};
