import type { Descendant } from 'slate';
import { beforeAll, expect, it } from 'vitest';
import { loadMarkdownEngine } from '../rich-text/markdown/loadMarkdownEngine';
import { htmlToEditorInput } from './input';
import { toMatrixCustomHTML, toPlainText, trimCustomHtml } from './output';
import { BlockType } from './types';

beforeAll(loadMarkdownEngine);

it('round-trips Markdown emphasis containing inline code through the editor', () => {
  const markdown = '**Pointed `config.yaml` at it**';
  const nodes = [{ type: BlockType.Paragraph, children: [{ text: markdown }] }] as Descendant[];
  const html = trimCustomHtml(
    toMatrixCustomHTML(nodes, { allowInlineMarkdown: true, allowBlockMarkdown: true })
  );

  expect(html).toBe('<p><strong>Pointed <code>config.yaml</code> at it</strong></p>');
  expect(toPlainText(htmlToEditorInput(html, true)).trim()).toBe(markdown);
});
