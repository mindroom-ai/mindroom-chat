import { describe, expect, it } from 'vitest';
import { MsgType } from 'matrix-js-sdk';
import { contentBytes } from '../matrix/protocol/longText';
import { shouldConvertPasteToAttachment } from './pasteAttachment';

const cutoff = 56 * 1024;
const estimate = (body: string, formatted_body: string) =>
  contentBytes({ msgtype: MsgType.Text, body, format: 'org.matrix.custom.html', formatted_body });

describe('pasteAttachment', () => {
  it('allows normal paste under the budget', () => {
    expect(
      shouldConvertPasteToAttachment({
        currentPlainText: 'hello',
        currentFormattedBody: '<strong>hello</strong>',
        pastedText: ' world',
      })
    ).toBe(false);
  });

  it.each([
    ['ASCII', 'world', 'world'],
    ['UTF-8', 'é🙂', 'é🙂'],
    ['HTML entities', `&<>"'`, '&amp;&lt;&gt;&quot;&#39;'],
  ])(
    'allows %s paste exactly at the cutoff but attaches one byte over',
    (_, pastedText, escaped) => {
      const currentFormattedBody = '<strong>hello</strong>';
      const overhead = estimate(pastedText, currentFormattedBody + escaped);
      const currentPlainText = 'x'.repeat(cutoff - overhead);
      const paste = { currentPlainText, currentFormattedBody, pastedText };

      expect(shouldConvertPasteToAttachment(paste)).toBe(false);
      expect(
        shouldConvertPasteToAttachment({ ...paste, currentPlainText: `${currentPlainText}x` })
      ).toBe(true);
    }
  );

  it('accounts for the paste in formatted HTML even when the editor supplies empty HTML', () => {
    const overhead = estimate('', '');
    const pastedText = 'x'.repeat(Math.floor((cutoff - overhead) / 2) + 1);
    expect(contentBytes({ msgtype: MsgType.Text, body: pastedText })).toBeLessThan(cutoff);
    expect(estimate(pastedText, pastedText)).toBeGreaterThan(cutoff);
    expect(
      shouldConvertPasteToAttachment({ currentPlainText: '', currentFormattedBody: '', pastedText })
    ).toBe(true);
  });
});
