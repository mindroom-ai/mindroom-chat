import { type IContent, MsgType } from 'matrix-js-sdk';
import { type Descendant, type Editor, Text } from 'slate';
import { type MessageCommand, sendsAsTyped, takeMessageCommand } from '../editor/messageCommand';
import { BlockType } from '../editor/types';
import {
  prepareEditorMessage,
  resolveTextMessage,
  type TextMessageDraft,
} from '../editor/messageOutput';

/** The message types `/me` and `/notice` pick. */
const MSGTYPE_BY_COMMAND: ReadonlyMap<MessageCommand, MsgType> = new Map([
  ['me', MsgType.Emote],
  ['notice', MsgType.Notice],
]);

const isBlankLine = (node: Descendant): boolean =>
  'type' in node &&
  node.type === BlockType.Paragraph &&
  node.children.every((child) => Text.isText(child) && child.text.trim() === '');

/**
 * Whether the composer holds only blank lines once any message command is off its start, a draft
 * `composeTextMessage` makes no message of. It stops at the first line that holds anything, so
 * it is cheap enough to ask at every change, which composing the message is not.
 */
export const holdsNoText = (editor: Editor, parseCommands = true): boolean =>
  (parseCommands ? takeMessageCommand(editor.children).document : editor.children).every(
    isBlankLine
  );

/** Snapshot the body, intentional mentions and Slate nodes without waiting for Markdown. */
export const prepareTextMessage = (
  editor: Editor,
  markdown: boolean,
  ownUserId: string | undefined,
  linkSchemes?: readonly string[],
  parseCommands = true
): TextMessageDraft | undefined => {
  const { command, document } = parseCommands
    ? takeMessageCommand(editor.children)
    : { command: undefined, document: editor.children };
  const msgtype = (command && MSGTYPE_BY_COMMAND.get(command)) ?? MsgType.Text;
  return prepareEditorMessage(editor, document, msgtype, ownUserId, {
    markdown: markdown && !sendsAsTyped(command),
    asTyped: command === 'plain',
    linkSchemes,
  });
};

export const composeTextMessage = async (
  ...args: Parameters<typeof prepareTextMessage>
): Promise<IContent | undefined> => {
  const draft = prepareTextMessage(...args);
  return draft && resolveTextMessage(draft);
};

/** The message with `userId` among its intentional mentions, as a question to that agent is. */
export const withMention = <T extends IContent>(content: T, userId: string): T => {
  const mentions = content['m.mentions'] ?? {};
  const userIds = mentions.user_ids ?? [];
  if (userIds.includes(userId)) return content;
  return { ...content, 'm.mentions': { ...mentions, user_ids: [...userIds, userId] } };
};
