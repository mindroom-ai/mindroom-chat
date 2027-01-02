import { MsgType } from 'matrix-js-sdk';
import { contentBytes } from '../matrix/protocol/longText';

export const MINDROOM_PASTE_EVENT_CONTENT_BUDGET_BYTES = 56 * 1024;

const escapeHtmlText = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const shouldConvertPasteToAttachment = ({
  currentPlainText,
  currentFormattedBody,
  pastedText,
}: {
  currentPlainText: string;
  currentFormattedBody: string;
  pastedText: string;
}): boolean =>
  contentBytes({
    msgtype: MsgType.Text,
    body: `${currentPlainText}${pastedText}`,
    format: 'org.matrix.custom.html',
    formatted_body: `${currentFormattedBody}${escapeHtmlText(pastedText)}`,
  }) > MINDROOM_PASTE_EVENT_CONTENT_BUDGET_BYTES;
