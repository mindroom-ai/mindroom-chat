import { isTag, isText, type ChildNode, type Text } from 'domhandler';
import { Element, Text as DomText } from 'html-react-parser';
import { tokenizeTextWithLatex } from '../../rich-text/math';
import { normalize } from '../agent-run/replyDomNodes';
import { importedLinkLists } from './importedLinkLists';
import { RoomMention } from './HtmlBlocks.css';
import { ROOM_TOKEN } from './roomMentions';

// Inline formatting does not end a token: <b>@room</b>:example.org is still an ID.
const INLINE_TAGS = new Set('a b code del em font i s span strike strong sub sup u'.split(' '));

type Token = { start: number; end: number; value: string };

/** Do not cut through literal links, backticks or unstructured math in a text node. */
const mentionNodes = (node: Text, tokens: Token[]): ChildNode[] => {
  const segments = tokenizeTextWithLatex(node.data);
  if (segments.some(({ type }) => type === 'math')) return [node];
  let offset = 0;
  let cursor = 0;
  let index = 0;
  const result: ChildNode[] = [];
  for (const segment of segments) {
    const end = offset + segment.content.length;
    while (tokens[index] && tokens[index]!.start < end) {
      const token = tokens[index++]!;
      if (segment.type !== 'text' || token.start < offset || token.end > end) continue;
      if (token.start > cursor) result.push(new DomText(node.data.slice(cursor, token.start)));
      result.push(
        new Element('span', { class: RoomMention, dir: 'ltr', 'data-room-mention': '' }, [
          new DomText(token.value),
        ])
      );
      cursor = token.end;
    }
    offset = end;
  }
  if (!result.length) return [node];
  if (cursor < node.data.length) result.push(new DomText(node.data.slice(cursor)));
  return result;
};

const projectMentions = (nodes: readonly ChildNode[], plainBody: string): readonly ChildNode[] => {
  let text = '';
  // Alternating start/end offsets, for outer blockquotes only.
  const quoteBounds: number[] = [];
  const sources: { node: Text; start: number }[] = [];
  const read = (children: readonly ChildNode[], prose: boolean) => {
    for (const node of children) {
      if (isText(node)) {
        if (prose && node.data.includes('@')) sources.push({ node, start: text.length });
        text += node.data;
      } else if (isTag(node)) {
        const block = !INLINE_TAGS.has(node.name);
        if (block) text += ' ';
        const quote = prose && node.name === 'blockquote' && quoteBounds.length % 2 === 0;
        if (quote) quoteBounds.push(text.length);
        read(
          node.children,
          prose &&
            !['a', 'code', 'pre'].includes(node.name) &&
            !('data-mx-maths' in node.attribs) &&
            !('data-mx-spoiler' in node.attribs)
        );
        if (quote) quoteBounds.push(text.length);
        if (block) text += ' ';
      }
    }
  };
  read(nodes, true);

  const matchesBody = (expected: string) => {
    if (normalize(text) === normalize(expected)) return true;
    if (!quoteBounds.length) return false;
    // Split into alternating prose and whole quote blocks. Only remove prefixes in quote blocks.
    const parts = expected.split(/(^[ \t]*>[ \t]+[^\r\n]*(?:\r?\n[ \t]*>[ \t]+[^\r\n]*)*)/gm);
    return (
      parts.length === quoteBounds.length + 1 &&
      [0, ...quoteBounds].every((start, i) => {
        const part = parts[i]!;
        const plain = i % 2 === 0 ? part : part.replace(/^[ \t]*>[ \t]+/gm, '');
        return normalize(text.slice(start, quoteBounds[i])) === normalize(plain);
      })
    );
  };
  // Restore a bridge alias only when the bodies agree apart from a single token.
  const [original, extra] = plainBody.matchAll(ROOM_TOKEN);
  const displayTokens = [...text.matchAll(ROOM_TOKEN)];
  const alias =
    !extra &&
    displayTokens.length === 1 &&
    (original?.[0] === '@all' || original?.[0] === '@here') &&
    matchesBody(plainBody.replace(ROOM_TOKEN, '@room'))
      ? original[0]
      : undefined;
  const tokens = new Map<Text, Token[]>();
  let sourceIndex = 0;
  for (const match of displayTokens) {
    let source = sources[sourceIndex];
    while (source && source.start + source.node.data.length <= match.index) {
      source = sources[++sourceIndex];
    }
    if (!source) break;
    const offset = match.index - source.start;
    if (offset < 0 || offset + match[0].length > source.node.data.length) continue;
    const list = tokens.get(source.node) ?? [];
    list.push({
      start: offset,
      end: offset + match[0].length,
      value: match[0] === '@room' && alias ? alias : match[0],
    });
    tokens.set(source.node, list);
  }
  if (!tokens.size) return nodes;
  const rewrite = (children: readonly ChildNode[]): ChildNode[] =>
    children.flatMap((node): ChildNode[] => {
      if (isText(node)) {
        const matches = tokens.get(node);
        if (matches) return mentionNodes(node, matches);
      } else if (isTag(node) && node.children.length) {
        const projected = rewrite(node.children);
        if (
          projected.length !== node.children.length ||
          projected.some((child, i) => child !== node.children[i])
        ) {
          return [new Element(node.name, node.attribs, projected)];
        }
      }
      return [node];
    });
  return rewrite(nodes);
};

/** Shared display-only projection of sanitized chronological message HTML. */
export const projectChronologicalMessageDom = (
  nodes: readonly ChildNode[],
  roomMentionBody?: string
): readonly ChildNode[] =>
  importedLinkLists(
    roomMentionBody === undefined ? nodes : projectMentions(nodes, roomMentionBody)
  );
