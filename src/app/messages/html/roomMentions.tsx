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
  text: string,
  renderText: (text: string) => StyledText
): StyledText => {
  const parts: StyledText = [];
  let start = 0;
  for (const match of text.matchAll(ROOM_TOKEN)) {
    if (match.index > start) {
      parts.push(<Fragment key={start}>{renderText(text.slice(start, match.index))}</Fragment>);
    }
    parts.push(
      <span key={`room-${match.index}`} className={RoomMention} data-room-mention="" dir="ltr">
        {renderText(match[0])}
      </span>
    );
    start = match.index + match[0].length;
  }
  if (start === 0) return renderText(text);
  if (start < text.length) {
    parts.push(<Fragment key={start}>{renderText(text.slice(start))}</Fragment>);
  }
  return parts;
};
