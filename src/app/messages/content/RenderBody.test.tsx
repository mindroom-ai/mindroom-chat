import type { MatrixClient } from 'matrix-js-sdk';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { HTMLReactParserOptions } from 'html-react-parser';
import type { Opts } from 'linkifyjs';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';

const sanitizeCustomHtmlSpy = vi.hoisted(() => vi.fn((html: string) => html));

vi.mock('../../rich-text/sanitize', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../rich-text/sanitize')>();
  return {
    ...original,
    sanitizeCustomHtml: sanitizeCustomHtmlSpy,
  };
});

vi.mock('./FallbackContent', () => ({
  MessageEmptyContent: () => React.createElement('span', { 'data-testid': 'empty-content' }),
}));

const renderTextWithLatexSpy = vi.fn((text: string, _params: unknown) =>
  React.createElement('span', null, text)
);

vi.mock('../html/react-custom-html-parser', () => ({
  renderTextWithLatex: (text: string, params: unknown) => renderTextWithLatexSpy(text, params),
}));

vi.mock('../../approvals/ApprovalArgumentFields.css', () => ({
  Arguments: 'Arguments',
  Fields: 'Fields',
  Key: 'Key',
  Value: 'Value',
  Clamped: 'Clamped',
  Scalar: 'Scalar',
  Code: 'Code',
  Toggle: 'Toggle',
  Count: 'Count',
}));

vi.mock('../html/HtmlBlocks.css', () => ({
  Block: 'Block',
  BlockBody: 'BlockBody',
  BlockChevron: 'BlockChevron',
  BlockHeader: 'BlockHeader',
  BlockHeaderMeta: 'BlockHeaderMeta',
  PasteMarkerBadge: 'PasteMarkerBadge',
  PasteMarkerBadgeMeta: 'PasteMarkerBadgeMeta',
}));

// eslint-disable-next-line import/first
import { useToolTraceMarkerParserOptions } from '../html/HtmlBlocks';

// eslint-disable-next-line import/first
import { RenderBody } from './RenderBody';

const htmlReactParserOptions: HTMLReactParserOptions = {};
const linkifyOpts: Opts = {};

const renderBody = (body: string, customBody?: string, clientConfig: ClientConfig = {}) => (
  <ClientConfigProvider value={clientConfig}>
    <RenderBody
      body={body}
      customBody={customBody}
      htmlReactParserOptions={htmlReactParserOptions}
      linkifyOpts={linkifyOpts}
    />
  </ClientConfigProvider>
);

describe('RenderBody', () => {
  beforeEach(() => {
    sanitizeCustomHtmlSpy.mockClear();
    renderTextWithLatexSpy.mockClear();
  });

  it('renders custom HTML content', () => {
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(renderBody('hello', '<p>hello <strong>world</strong></p>'));
    });

    expect(JSON.stringify(renderer?.toJSON())).toContain('world');
    expect(sanitizeCustomHtmlSpy).toHaveBeenCalledTimes(1);
  });

  it('passes configured custom URI schemes to the message sanitizer', () => {
    const customBody = '<a href="obsidian://open?vault=notes&file=daily">Daily note</a>';
    act(() => {
      create(
        renderBody('Daily note', customBody, {
          messageRendering: {
            additionalAllowedUriSchemes: ['obsidian'],
          },
        })
      );
    });

    expect(sanitizeCustomHtmlSpy).toHaveBeenCalledWith(customBody, {
      additionalAllowedUriSchemes: ['obsidian'],
    });
  });

  it('does not re-sanitize or re-parse unchanged custom HTML on re-render', () => {
    const customBody = '<p>streamed <em>content</em></p>';
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(renderBody('streamed content', customBody));
    });
    expect(sanitizeCustomHtmlSpy).toHaveBeenCalledTimes(1);

    act(() => {
      renderer?.update(renderBody('streamed content', customBody));
    });
    act(() => {
      renderer?.update(renderBody('streamed content', customBody));
    });

    expect(sanitizeCustomHtmlSpy).toHaveBeenCalledTimes(1);
  });

  it('re-parses when the custom HTML changes', () => {
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(renderBody('chunk 1', '<p>chunk 1</p>'));
    });
    act(() => {
      renderer?.update(renderBody('chunk 2', '<p>chunk 2</p>'));
    });

    expect(sanitizeCustomHtmlSpy).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(renderer?.toJSON())).toContain('chunk 2');
  });

  it('renders plain text bodies without sanitize', () => {
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(renderBody('plain text body'));
    });

    expect(JSON.stringify(renderer?.toJSON())).toContain('plain text body');
    expect(sanitizeCustomHtmlSpy).not.toHaveBeenCalled();
  });

  it('renders the empty placeholder for an empty plain body with no formatted body', () => {
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(renderBody(''));
    });

    expect(JSON.stringify(renderer?.toJSON())).toContain('empty-content');
    expect(sanitizeCustomHtmlSpy).not.toHaveBeenCalled();
  });

  it('renders the plain-text body when customBody is an explicit empty string', () => {
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(renderBody('plain fallback', ''));
    });

    expect(JSON.stringify(renderer?.toJSON())).toContain('plain fallback');
    expect(sanitizeCustomHtmlSpy).not.toHaveBeenCalled();
  });

  it('renders the formatted body even when the plain-text fallback is empty', () => {
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(renderBody('', '<p>formatted only</p>'));
    });

    const json = JSON.stringify(renderer?.toJSON());
    expect(json).toContain('formatted only');
    expect(json).not.toContain('empty-content');
    expect(sanitizeCustomHtmlSpy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['plain content', '<p>streamed <strong>text</strong></p>'],
    ['content with a tool marker', '<p>streamed</p><p>🔧 <code>search</code> [1]</p>'],
  ])('stays memoized through the mindroom marker parser options for %s', (_case, html) => {
    // Mirrors the production composition in renderAgentMessageContent: content
    // resolved again on every render must keep the parser options, otherwise the
    // RenderBody memo is silently defeated on every render.
    function Body({ content }: { content: Record<string, unknown> }) {
      return (
        <RenderBody
          body={content.body as string}
          customBody={content.formatted_body as string}
          htmlReactParserOptions={useToolTraceMarkerParserOptions(htmlReactParserOptions, content)}
          linkifyOpts={linkifyOpts}
        />
      );
    }
    const content = () => ({
      msgtype: 'm.text',
      body: 'streamed text',
      format: 'org.matrix.custom.html',
      formatted_body: html,
    });
    const renderThroughWrapper = () => (
      <ClientConfigProvider value={{}}>
        <Body content={content()} />
      </ClientConfigProvider>
    );

    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(renderThroughWrapper());
    });
    act(() => {
      renderer?.update(renderThroughWrapper());
    });
    act(() => {
      renderer?.update(renderThroughWrapper());
    });

    expect(sanitizeCustomHtmlSpy).toHaveBeenCalledTimes(1);
  });

  it('memoizes plain-text latex rendering across re-renders with unchanged body inputs', () => {
    let renderer: ReactTestRenderer | undefined;
    const matrixReferences = { client: {} as MatrixClient, roomId: '!garden:example.org' };
    const renderPlain = (linkFavicons: boolean, references = matrixReferences) => (
      <ClientConfigProvider value={{ messageRendering: { linkFavicons } }}>
        <RenderBody
          body="plain text !garden:example.org"
          matrixReferences={references}
          htmlReactParserOptions={htmlReactParserOptions}
          linkifyOpts={linkifyOpts}
        />
      </ClientConfigProvider>
    );

    act(() => {
      renderer = create(renderPlain(false));
    });
    expect(renderTextWithLatexSpy).toHaveBeenCalledTimes(1);
    expect(renderTextWithLatexSpy.mock.calls[0]?.[1]).toMatchObject({ matrixReferences });

    act(() => {
      renderer?.update(renderPlain(true));
    });
    expect(renderTextWithLatexSpy).toHaveBeenCalledTimes(1);
    const references = { ...matrixReferences, roomId: '!orchard:example.org' };
    act(() => renderer?.update(renderPlain(true, references)));
    expect(renderTextWithLatexSpy).toHaveBeenCalledTimes(2);
    expect(renderTextWithLatexSpy.mock.calls[1]?.[1]).toMatchObject({
      matrixReferences: references,
    });
    act(() => renderer?.unmount());
  });
});
