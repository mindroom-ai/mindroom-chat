import type { IContent } from 'matrix-js-sdk';
import type { Descendant, Editor } from 'slate';
import { EDIT_AS_SOURCE_KEY } from '../../matrix/protocol/editAsSource';
import { trimReplyFromBody } from '../../matrix/room';
import { createParagraphElement, getMentions } from '../../editor/utils';
import {
  customHtmlEqualsPlainText,
  messageBody,
  toMatrixCustomHTML,
  toPlainText,
  trimCustomHtml,
} from '../../editor/output';
import { htmlHasEditorAtoms, htmlToEditorInput } from '../../editor/input';
import { renderComposerMarkdown } from '../../rich-text/markdown/composerMarkdown';
import { matchesPlainForwardHtml } from '../forward/forwardContent';

const CUSTOM_HTML = 'org.matrix.custom.html';

/**
 * The lines the editor starts with: the message's HTML, as Markdown source when Markdown is on,
 * or one line per line of its body when the HTML only displays the source. A reply fallback is
 * not part of the text.
 */
export const getEditorDocument = (
  content: Record<string, unknown>,
  markdown: boolean,
  linkSchemes?: readonly string[]
): Descendant[] => {
  const html = content.format === CUSTOM_HTML ? content.formatted_body : undefined;
  const rawBody = typeof content.body === 'string' ? content.body : '';
  const editAsSource = content[EDIT_AS_SOURCE_KEY] === true;
  const body = editAsSource ? rawBody : trimReplyFromBody(rawBody);
  if (!editAsSource && typeof html === 'string' && html.trim() !== '') {
    const plainForward = body === rawBody && matchesPlainForwardHtml(body, html);
    const matchesSource =
      body &&
      (plainForward || markdown) &&
      !htmlHasEditorAtoms(html) &&
      (plainForward || renderComposerMarkdown(body, linkSchemes).trimEnd() === html.trimEnd());
    if (!matchesSource) return htmlToEditorInput(html, markdown);
  }
  return body.split('\n').map((line) => createParagraphElement(line));
};

type EditedContent = {
  msgtype: string;
  body: string;
  format?: string;
  formatted_body?: string;
  'm.mentions': { user_ids?: string[]; room?: boolean };
};

/**
 * The `m.new_content` of an edit: the plain body, HTML only when it says more than the body,
 * and the people the text mentions (MSC3952). Undefined when no text is left.
 */
export const getEditedContent = (
  editor: Editor,
  markdown: boolean,
  msgtype: string,
  ownUserId?: string,
  linkSchemes?: readonly string[]
): EditedContent | undefined => {
  const body = messageBody(toPlainText(editor.children), markdown);
  if (body === '') return undefined;
  const html = trimCustomHtml(toMatrixCustomHTML(editor.children, { markdown, linkSchemes }));
  const mentioned = getMentions(editor, ownUserId);
  const mentions: EditedContent['m.mentions'] = {};
  if (mentioned.users.size > 0) mentions.user_ids = [...mentioned.users];
  if (mentioned.room) mentions.room = true;
  const formatting = customHtmlEqualsPlainText(html, body)
    ? {}
    : { format: CUSTOM_HTML, formatted_body: html };
  return { msgtype, body, ...formatting, 'm.mentions': mentions };
};

/** True when saving would send the text the message already has. */
export const isUnchanged = (before: Record<string, unknown>, after: IContent): boolean =>
  before.body === after.body &&
  (before.format === CUSTOM_HTML && typeof before.formatted_body === 'string'
    ? before.formatted_body.trimEnd()
    : undefined) ===
    (typeof after.formatted_body === 'string' ? after.formatted_body.trimEnd() : undefined);
