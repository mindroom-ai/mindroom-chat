import { type Descendant, Text } from 'slate';
import type { ParagraphElement } from './slate';
import { BlockType } from './types';

/**
 * The slash commands that change the message being sent, typed at the very start of it. The
 * composer runs them; the composer's styling of typed Markdown reads them the same way.
 */
export const MESSAGE_COMMANDS = ['me', 'notice', 'plain'] as const;

export type MessageCommand = (typeof MESSAGE_COMMANDS)[number];

const isMessageCommand = (name: string): name is MessageCommand =>
  (MESSAGE_COMMANDS as readonly string[]).includes(name);

/** Whether a message command sends what was typed as it is, without reading Markdown in it. */
export const sendsAsTyped = (command: MessageCommand | undefined): boolean => command === 'plain';

/** A `/command` as a word of its own at the start, and the blank space after it. */
const LEADING_COMMAND = /^\/([a-z][a-z0-9_-]*)(\s+|$)/i;

const isParagraph = (node: Descendant | undefined): node is ParagraphElement =>
  !!node && 'type' in node && node.type === BlockType.Paragraph;

/** Reads the command word and its length (including whitespace) in the first plain-text run. */
export const readLeadingCommandWord = (
  document: Descendant[],
  { allowSplitText = false } = {}
): { name: string; length: number } | undefined => {
  const [firstBlock] = document;
  if (!isParagraph(firstBlock)) return undefined;
  const [firstRun] = firstBlock.children;
  if (!Text.isText(firstRun) || firstRun.code) return undefined;
  const match = LEADING_COMMAND.exec(firstRun.text);
  const name = match?.[1];
  if (!match || !name) return undefined;
  if (match[2] === '') {
    // A warning can name the first run of a split word, but not if any of the word is code.
    for (const child of firstBlock.children.slice(1)) {
      if (!Text.isText(child) || /^\s/.test(child.text)) break;
      if (!child.text) continue;
      if (!allowSplitText || child.code) return undefined;
      if (/\s/.test(child.text)) break;
    }
  }
  return { name, length: match[0].length };
};

/** The command that changes how the composer sends the message, if any. */
export const findMessageCommand = (
  document: Descendant[]
): { command: MessageCommand; length: number } | undefined => {
  const found = readLeadingCommandWord(document);
  if (!found || !isMessageCommand(found.name)) return undefined;
  return { command: found.name, length: found.length };
};

/** Splits the leading message command off the composer's text: the command, and the rest. */
export const takeMessageCommand = (
  document: Descendant[]
): { command?: MessageCommand; document: Descendant[] } => {
  const found = findMessageCommand(document);
  const [firstBlock, ...otherBlocks] = document;
  if (!found || !isParagraph(firstBlock)) return { document };
  const [firstRun, ...otherRuns] = firstBlock.children;
  if (!Text.isText(firstRun)) return { document };
  const rest = { ...firstRun, text: firstRun.text.slice(found.length) };
  const paragraph: ParagraphElement = { ...firstBlock, children: [rest, ...otherRuns] };
  return { command: found.command, document: [paragraph, ...otherBlocks] };
};
