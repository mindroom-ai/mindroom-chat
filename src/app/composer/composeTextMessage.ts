import { type IContent, MsgType } from 'matrix-js-sdk';
import { type Descendant, type Editor, Text } from 'slate';
import { type MessageCommand, sendsAsTyped, takeMessageCommand } from '../editor/messageCommand';
import { BlockType } from '../editor/types';
import { getMentions } from '../editor/utils';
import {
  customHtmlEqualsPlainText,
  messageBody,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
} from '../editor/output';
import { getMarkdownEngine, loadMarkdownEngine } from '../rich-text/markdown/loadMarkdownEngine';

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

export type TextMessageDraft = {
  content: IContent & { body: string };
  format: () => string | undefined | Promise<string>;
};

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
  // `/plain` sends what was typed as it is, without reading Markdown in it.
  const readMarkdown = markdown && !sendsAsTyped(command);
  const body = messageBody(toPlainText(document), readMarkdown);
  if (body === '') return undefined;
  const render = () =>
    trimCustomHtml(
      toMatrixCustomHTML(document, {
        allowInlineMarkdown: readMarkdown,
        allowBlockMarkdown: readMarkdown,
        allowTextFormatting: true,
        linkSchemes,
      })
    );

  // Intentional mentions (MSC3952): only the users and @room the composer holds as pills.
  const { users, room: mentionsRoom } = getMentions(editor, ownUserId);
  const mentions: { user_ids?: string[]; room?: boolean } = {};
  if (users.size > 0) mentions.user_ids = [...users];
  if (mentionsRoom) mentions.room = true;

  return {
    content: { msgtype, body, 'm.mentions': mentions },
    format: () => {
      if (command === 'plain') return undefined;
      if (readMarkdown && !getMarkdownEngine()) return loadMarkdownEngine().then(render);
      return render();
    },
  };
};

/** Resolve the wire HTML, without a wait when Markdown is disabled or already loaded. */
export const resolveTextMessage = ({
  content,
  format,
}: TextMessageDraft): IContent | Promise<IContent> => {
  const finish = (html: string | undefined): IContent =>
    html === undefined || customHtmlEqualsPlainText(html, content.body)
      ? content
      : { ...content, format: 'org.matrix.custom.html', formatted_body: html };
  const html = format();
  return html instanceof Promise ? html.then(finish) : finish(html);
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
