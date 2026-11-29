// @vitest-environment jsdom
import parse from 'html-react-parser';
import { MatrixEvent } from 'matrix-js-sdk';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createPasteMarker,
  formatPasteMarkerAsHtml,
  parsePasteMarker,
} from '../../matrix/protocol/pasteAttachmentMarker';
import { resolveHtmlReactParserOptions } from '../../rich-text/htmlReactParserOptions';
import { PasteAttachmentsContext } from '../pasteAttachments';
import { useToolTraceMarkerParserOptions } from './HtmlBlocks';

vi.mock('../content/PasteInlinePreview', () => ({
  PasteInlinePreview: () => <div data-testid="preview" />,
}));

afterEach(cleanup);
const id = 'paste-a3f19c';
const fileName = 'mindroom-paste-a3f19c.txt';
const chars = 33727;
const marker = formatPasteMarkerAsHtml(
  parsePasteMarker(createPasteMarker({ id, chars, fileName }))!
);
const pastes = new Map([
  [
    id,
    {
      event: new MatrixEvent({}),
      attachment: {
        id,
        chars,
        fileName,
        mimeType: 'text/plain',
        mxcUri: 'mxc://example.org/paste',
      },
    },
  ],
]);

function Body({ html }: { html: string }) {
  const options = useToolTraceMarkerParserOptions({}, { formatted_body: html });
  return <>{parse(html, resolveHtmlReactParserOptions(options))}</>;
}

it('splits text around the preview and does not leave an empty paragraph for a paste on its own', () => {
  const { container } = render(
    <PasteAttachmentsContext value={{ pastes, autoPreview: true }}>
      <Body html={`<p>Before ${marker} after</p><p> ${marker}<br></p>`} />
    </PasteAttachmentsContext>
  );
  expect(Array.from(container.children, (node) => node.tagName)).toEqual(['P', 'DIV', 'P', 'DIV']);
  expect(container.querySelector('p')?.textContent).toBe('Before ');
  expect(screen.getByText('after').tagName).toBe('P');
  expect(screen.getAllByTestId('preview')).toHaveLength(2);
});

it('uses a compact chip for unavailable files or markers inside inline formatting', () => {
  const { container } = render(<Body html={`<p>Before ${marker}</p>`} />);
  expect(screen.getByText('Pasted text · 33.7K chars')).toBeDefined();
  expect(container.innerHTML).not.toContain(id);
  expect(container.innerHTML).not.toContain(fileName);
  render(
    <PasteAttachmentsContext value={{ pastes, autoPreview: true }}>
      <Body html={`<p><strong>${marker}</strong></p>`} />
    </PasteAttachmentsContext>
  );
  expect(screen.queryByTestId('preview')).toBeNull();
  expect(screen.getAllByText('Pasted text · 33.7K chars')).toHaveLength(2);
});
