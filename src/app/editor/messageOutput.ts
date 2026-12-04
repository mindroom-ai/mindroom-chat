import type { IContent } from 'matrix-js-sdk';
import type { Descendant, Editor } from 'slate';
import { getMarkdownEngine, requireMarkdownEngine } from '../rich-text/markdown/loadMarkdownEngine';
import {
  customHtmlEqualsPlainText,
  messageBody,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
} from './output';
import { getMentions } from './utils';

export type TextMessageDraft = {
  content: IContent & { body: string };
  format: () => string | undefined | Promise<string>;
};

/** Capture the Slate document and intentional mentions; formatting can wait for the engine. */
export const prepareEditorMessage = (
  editor: Editor,
  document: Descendant[],
  msgtype: string,
  ownUserId: string | undefined,
  {
    markdown,
    asTyped,
    linkSchemes,
  }: {
    markdown: boolean;
    asTyped?: boolean;
    linkSchemes?: readonly string[];
  }
): TextMessageDraft | undefined => {
  const body = messageBody(toPlainText(document), markdown);
  if (body === '') return undefined;
  const { users, room } = getMentions(editor, ownUserId);
  const mentions: { user_ids?: string[]; room?: boolean } = {};
  if (users.size > 0) mentions.user_ids = [...users];
  if (room) mentions.room = true;
  const render = () => trimCustomHtml(toMatrixCustomHTML(document, { markdown, linkSchemes }));
  return {
    content: { msgtype, body, 'm.mentions': mentions },
    format: () => {
      if (asTyped) return undefined;
      if (markdown && !getMarkdownEngine()) return requireMarkdownEngine().then(render);
      return render();
    },
  };
};

/** Resolve wire HTML, without a wait when Markdown is off or already loaded. */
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

/** Compose a captured editor draft for a caller that can always await its wire content. */
export const composeEditorMessage = async (
  draft: TextMessageDraft | undefined
): Promise<IContent | undefined> => draft && resolveTextMessage(draft);
