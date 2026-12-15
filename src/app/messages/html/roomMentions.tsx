import { createContext, Fragment, type JSX } from 'react';
import { isTag, isText, type ChildNode } from 'domhandler';
import { normalize } from '../agent-run/replyDomNodes';
import { RoomMention } from './HtmlBlocks.css';

type RoomLabel = '@room' | '@all' | '@here';
export const RoomMentionLabel = createContext<RoomLabel | undefined>(undefined);

// Match prose tokens, not e-mail, Matrix IDs, usernames with suffixes or URL components.
const ROOM_TOKEN = /(?<![^\s([{“‘])@(room|all|here)(?=$|[\s)\]}”’!?、。！？]|[.,;:](?=$|\s))/gu;
const textOf = (nodes: readonly ChildNode[]): string =>
  nodes
    .map((node) => {
      if (isText(node)) return node.data;
      if (!isTag(node)) return '';
      const text = textOf(node.children);
      return /^(p|div|li|br|blockquote|pre|h[1-6])$/.test(node.name) ? ` ${text} ` : text;
    })
    .join('');

/** Restore a bridge's original label only when the bodies agree apart from a single token. */
export const roomMentionLabel = (body: string, dom?: readonly ChildNode[]): RoomLabel => {
  if (!dom || !body.includes('@')) return '@room';
  const plain = normalize(body);
  const [match, extra] = Array.from(plain.matchAll(ROOM_TOKEN));
  if (!match || extra || (match[0] !== '@all' && match[0] !== '@here')) return '@room';
  const display = normalize(textOf(dom));
  return display === plain.replace(ROOM_TOKEN, '@room') ? match[0] : '@room';
};

type StyledText = (string | JSX.Element)[];
export const renderRoomMentions = (
  text: string,
  roomLabel: RoomLabel,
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
        {renderText(match[0] === '@room' ? roomLabel : match[0])}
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
