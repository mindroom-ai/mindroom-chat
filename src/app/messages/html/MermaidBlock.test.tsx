// @vitest-environment jsdom
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { EventEmitter } from 'node:events';
import { color } from 'folds';
import parse from 'html-react-parser';
import {
  ClientEvent,
  EventStatus,
  MatrixEvent,
  type EventTimelineSet,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import type { ComponentProps, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as attachmentRepository from '../../event-store/cache/attachmentRepository';
import { applyAppTheme } from '../../theme/appliedTheme';
import { LightTheme, MidnightTheme } from '../../theme/useTheme';
import { markClientDeactivated } from '../../matrix/client/closeClient';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { BORROWED_AI_RUN_KEY } from '../../matrix/protocol/editMetadata';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { sanitizeText } from '../../rich-text/sanitize';
import {
  collectPaneFindRanges,
  revealActiveRangeDetails,
} from '../../timeline/find/timelineFindHighlights';
import { ToolCallMessageContext, type ToolCallMessage } from '../agent-run/toolCallStatus';
import { AskAgentToFix } from '../AskAgentToFix';
import { RenderMessageContent } from '../content/RenderMessageContent';
import type { ImageOverlay } from '../content/ImageOverlay';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from './react-custom-html-parser';
import {
  MermaidSyntaxError,
  buildMermaidPolicy,
  buildMermaidSandboxDocument,
  readMermaidTheme,
  renderMermaidDiagram,
  resetMermaidSandbox,
  sanitizeMermaidSvg,
  SECURE_CONFIG_KEYS,
  type MermaidThemeConfig,
} from './lazyMermaid';

const clipboardMocks = vi.hoisted(() => ({
  copyToClipboard: vi.fn<(text: string) => Promise<boolean>>(),
}));
const overlay = vi.hoisted(() =>
  vi.fn(({ src, alt }: ComponentProps<typeof ImageOverlay>) => <img src={src} alt={alt} />)
);

vi.mock('../../lib/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/dom')>()),
  copyToClipboard: clipboardMocks.copyToClipboard,
}));
vi.mock('../content/ImageOverlay', () => ({ ImageOverlay: overlay }));
vi.mock('../../rich-text/CustomHtml.css', () => ({
  ...Object.fromEntries(
    [
      'BlockQuote',
      'Heading',
      'List',
      'Paragraph',
      'MarginSpaced',
      'CodeBlock',
      'CodeBlockHeader',
      'CodeBlockLabel',
      'CodeBlockLabelText',
      'CodeBlockLanguageIcon',
      'CodeBlockActions',
      'CodeBlockAction',
      'CodeBlockActionIcon',
      'CodeBlockScroll',
      'CodeBlockInternal',
      'CodeBlockBottomShadow',
      'Code',
      'EmoticonBase',
      'highlightText',
    ].map((name) => [name, name])
  ),
  Mention: () => 'Mention',
  Spoiler: () => 'Spoiler',
  Emoticon: () => 'Emoticon',
}));
vi.mock('./MermaidBlock.css', () =>
  Object.fromEntries(
    [
      'MermaidViewport',
      'MermaidButton',
      'MermaidSvg',
      'MermaidToggle',
      'MermaidStatus',
      'FailedHeader',
      'FailedToggle',
      'FailedLabel',
      'FailedBody',
      'ParserDetail',
    ].map((n) => [n, n])
  )
);
vi.mock('../../rich-text/matrixMath.css', () => ({
  MathInline: 'MathInline',
  MathBlock: 'MathBlock',
}));
vi.mock('../../rich-text/ScrollableTable.css', () => ({}));
vi.mock('./HtmlBlocks.css', () => ({}));
vi.mock('../../approvals/ApprovalArgumentFields.css', () => ({}));

type RenderHandler = (source: string, theme: MermaidThemeConfig) => Promise<string> | string;

const sampleSvg = (label: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><g><text>${label}</text></g></svg>`;
// Mermaid 12.4.1's `info` diagram emits no height or viewBox.
const infoSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="100%" style="max-width: 400px;">' +
  '<g><text x="100" y="100">v12.4.1</text></g></svg>';
const diagramTrigger = () => screen.findByRole('button', { name: 'Mermaid diagram' });
const viewerImage = () => screen.queryByRole('img', { name: 'Mermaid diagram' });

/**
 * Drives the real `lazyMermaid.ts` `MessageChannel` handshake for any sandboxed Mermaid iframe
 * appended in jsdom (which does not execute external scripts inside `srcdoc`).
 */
const installSandboxDriver = (renderMock: RenderHandler) => {
  const boot = { loaded: true, enabled: true };
  const frames: HTMLIFrameElement[] = [];
  const originalAppendChild = document.body.appendChild.bind(document.body);
  const spy = vi
    .spyOn(document.body, 'appendChild')
    .mockImplementation(<T extends Node>(node: T) => {
      const result = originalAppendChild(node);
      if (node instanceof HTMLIFrameElement && node.getAttribute('sandbox') === 'allow-scripts') {
        frames.push(node);
        const win = node.contentWindow!;
        Object.defineProperty(win, 'postMessage', {
          configurable: true,
          value: (data: unknown, _targetOrigin?: string, transfer?: Transferable[]) => {
            if (
              data &&
              typeof data === 'object' &&
              'type' in data &&
              data.type === 'mindroom.mermaid.init' &&
              transfer?.[0]
            ) {
              const port = transfer[0] as MessagePort;
              port.onmessage = async (event: MessageEvent) => {
                const req = event.data as { id: number; source: string; theme: MermaidThemeConfig };
                try {
                  const svg = await renderMock(req.source, req.theme);
                  port.postMessage({ id: req.id, svg });
                } catch (error) {
                  port.postMessage({
                    id: req.id,
                    ...(error instanceof Error ? { error: error.message } : (error as object)),
                  });
                }
              };
              port.start();
              port.postMessage({ type: 'mindroom.mermaid.ready' });
            }
          },
        });
        if (boot.enabled)
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                data: { type: 'mindroom.mermaid.boot', loaded: boot.loaded },
                origin: 'null',
                source: win,
              })
            );
          });
      }
      return result;
    });
  return { frames, boot, restore: () => spy.mockRestore() };
};

const renderMessageHtml = (html: string, highlightRegex?: RegExp) => {
  const options = getReactCustomHtmlParser({} as MatrixClient, undefined, {
    linkifyOpts: LINKIFY_OPTS,
    highlightRegex,
  });
  return render(<div>{parse(html, options)}</div>);
};

let sandboxRenderMock: ReturnType<typeof vi.fn<RenderHandler>>;
let sandboxDriver: ReturnType<typeof installSandboxDriver>;

beforeEach(() => {
  resetMermaidSandbox();
  clipboardMocks.copyToClipboard.mockReset();
  overlay.mockClear();
  sandboxRenderMock = vi.fn<RenderHandler>();
  sandboxDriver = installSandboxDriver((source, theme) => sandboxRenderMock(source, theme));
  applyAppTheme(LightTheme);
});

afterEach(() => {
  cleanup();
  resetMermaidSandbox();
  sandboxDriver.restore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.documentElement.className = '';
  delete document.documentElement.dataset.themeKind;
  document.body.className = '';
  document.body.style.cssText = '';
});

describe('Mermaid sandbox policy and document', () => {
  it('enforces a strict CSP that allows only the pinned mermaid.min.js and blocks external loads', () => {
    const url = 'https://chat.example/assets/canvas-libs-abc123/mermaid.min.js';
    const policy = buildMermaidPolicy(url);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain(`script-src 'unsafe-inline' ${url}`);
    expect(policy).toContain("style-src 'unsafe-inline'");
    expect(policy).toContain('img-src data:');
    expect(policy).toContain('font-src data:');
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).toContain("frame-src 'none'");
    expect(policy).toContain("worker-src 'none'");
    expect(policy).toContain("media-src 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'none'");

    const doc = buildMermaidSandboxDocument(url);
    expect(doc).toContain(`<script src="${url}"></script>`);
    expect(doc).toContain("securityLevel: 'strict'");
    expect(doc).toContain('htmlLabels: false');
    expect(doc).toContain('flowchart: { htmlLabels: false }');
    expect(doc).toContain('class: { htmlLabels: false }');
    expect(doc).toContain("journey: { textPlacement: 'tspan' }");
    expect(doc).toContain('suppressErrorRendering: true');
    expect(SECURE_CONFIG_KEYS).toEqual(
      expect.arrayContaining([
        'securityLevel',
        'suppressErrorRendering',
        'htmlLabels',
        'flowchart',
        'class',
        'journey',
        'themeCSS',
        'fontFamily',
        'altFontFamily',
      ])
    );
  });
});

describe('MermaidBlock', () => {
  it.each([
    ['pointer', 1, 'requestClose'],
    ['keyboard', 0, 'onImageError'],
  ] as const)(
    'opens the existing viewer on %s activation and can dismiss it',
    async (_input, detail, close) => {
      const createObjectURL = vi.fn();
      vi.stubGlobal(
        'URL',
        class extends URL {
          static override createObjectURL = createObjectURL;
        }
      );
      sandboxRenderMock.mockResolvedValue(sampleSvg('A to B'));
      renderMessageHtml('<pre><code class="language-mermaid">graph TD\n  A --&gt; B</code></pre>');

      const trigger = await diagramTrigger();
      expect(trigger).toBeInstanceOf(HTMLButtonElement);
      expect(overlay).not.toHaveBeenCalled();
      // jsdom does not synthesize the native button click (detail: 0) from Enter or Space.
      const click = createEvent.click(trigger, { detail });
      const stopPropagation = vi.spyOn(click, 'stopPropagation');
      expect(fireEvent(trigger, click)).toBe(false);
      expect(stopPropagation).toHaveBeenCalledOnce();
      const props = overlay.mock.lastCall?.[0];
      expect(props).toMatchObject({
        src: expect.stringMatching(/^data:image\/svg\+xml;base64,/),
        alt: 'Mermaid diagram',
        allowDownload: false,
        maxZoom: 16,
      });
      expect(sandboxRenderMock).toHaveBeenCalledOnce();
      expect(createObjectURL).not.toHaveBeenCalled();

      act(() => props?.[close]?.());
      expect(viewerImage()).toBeNull();
    }
  );

  it('keeps passive diagrams inline without a zoom trigger', async () => {
    sandboxRenderMock.mockResolvedValue(sampleSvg('A to B'));
    const options = getReactCustomHtmlParser({} as MatrixClient, undefined, {
      linkifyOpts: LINKIFY_OPTS,
    });
    render(
      <ToolCallMessageContext value={{ passive: true }}>
        {parse('<pre><code class="language-mermaid">graph TD\n  A --&gt; B</code></pre>', options)}
      </ToolCallMessageContext>
    );
    const region = await screen.findByRole('region', { name: 'Mermaid diagram' });
    const svg = region.querySelector('svg')!;
    expect(svg.textContent).toBe('A to B');
    fireEvent.click(svg);
    expect(overlay).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Mermaid diagram' })).toBeNull();
  });

  it('finds the rendered diagram label without matching the code-block controls', async () => {
    sandboxRenderMock.mockResolvedValue(sampleSvg('Source'));
    const { container } = renderMessageHtml(
      '<div data-message-id="$row"><div data-find-searchable="body">' +
        '<pre><code class="language-mermaid">flowchart LR\n  A[Source]</code></pre>' +
        '</div></div>'
    );
    const trigger = await diagramTrigger();
    expect(screen.getByRole('button', { name: 'Show source' }).textContent).toBe('Source');

    const { all, activeRange } = collectPaneFindRanges(container, 'Source', {
      eventId: '$row',
      field: 'body',
      occurrenceInField: 0,
      occurrenceInEvent: 0,
    });

    expect(all.map(String)).toEqual(['Source']);
    expect(activeRange).toBe(all[0]);
    expect(activeRange?.startContainer.parentElement).toBe(trigger.querySelector('svg text'));
  });

  it('uses the rendered SVG viewport to open the info diagram without intrinsic size', async () => {
    sandboxRenderMock.mockResolvedValue(infoSvg);
    renderMessageHtml('<pre><code class="language-mermaid">info</code></pre>');

    const trigger = await diagramTrigger();
    const svg = trigger.querySelector('svg')!;
    const measure = vi
      .spyOn(svg, 'getBoundingClientRect')
      .mockReturnValue(new DOMRect(0, 0, 237.5, 150));
    expect(measure).not.toHaveBeenCalled();
    expect(viewerImage()).toBeNull();

    fireEvent.click(trigger);

    const src = viewerImage()?.getAttribute('src');
    expect(src).toMatch(/^data:image\/svg\+xml;base64,/);
    const root = new DOMParser().parseFromString(
      atob(src!.split(',')[1]!),
      'image/svg+xml'
    ).documentElement;
    expect(root.getAttribute('viewBox')).toBe('0 0 237.5 150');
    expect(root.getAttribute('width')).toBe('237.5');
    expect(root.getAttribute('height')).toBe('150');
    expect(svg.getAttribute('width')).toBe('100%');
    expect(svg.hasAttribute('viewBox')).toBe(false);
    expect(sandboxRenderMock).toHaveBeenCalledOnce();
  });

  it('reports an unavailable zoom when the info diagram has no measurable viewport', async () => {
    sandboxRenderMock.mockResolvedValue(infoSvg);
    renderMessageHtml('<pre><code class="language-mermaid">info</code></pre>');

    const trigger = await diagramTrigger();
    expect(screen.queryByRole('alert')).toBeNull();

    // jsdom returns zero dimensions without a layout engine.
    fireEvent.click(trigger);

    expect(viewerImage()).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe('Failed to load image!');
    expect(trigger.isConnected).toBe(true);
  });

  it('lazily creates one hidden sandboxed iframe and ignores non-mermaid blocks', async () => {
    sandboxRenderMock.mockResolvedValue(sampleSvg('Flow A to B'));

    const tsView = renderMessageHtml('<pre><code class="language-ts">const x = 1;</code></pre>');
    expect(sandboxDriver.frames).toHaveLength(0);
    expect(sandboxRenderMock).not.toHaveBeenCalled();
    tsView.unmount();

    renderMessageHtml('<pre><code class="language-mermaid">graph TD\n  A --&gt; B</code></pre>');

    const region = await screen.findByRole('region', { name: 'Mermaid diagram' });
    expect(region.getAttribute('tabindex')).toBe('0');
    expect(region.innerHTML).toContain('Flow A to B');
    expect(screen.getByText('mermaid')).toBeTruthy();

    expect(sandboxDriver.frames).toHaveLength(1);
    const frame = sandboxDriver.frames[0]!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    expect(frame.tabIndex).toBe(-1);
    expect(frame.srcdoc).toContain('assets/canvas-libs/mermaid.min.js');
    expect(sandboxRenderMock).toHaveBeenCalledWith(
      'graph TD\n  A --> B',
      expect.objectContaining({ darkMode: false })
    );
  });

  it.each([
    ['flowchart', 'flowchart LR\n  A -->|yes| B'],
    ['statediagram', 'stateDiagram-v2\n  A --> B : yes'],
  ])('renders an opaque palette-coloured edge label (%s)', async (svgClass, source) => {
    const surface = '#123456';
    const surfaceVar = /^var\((--[\w-]+)/.exec(color.SurfaceVariant.Container)![1]!;
    document.body.style.setProperty(surfaceVar, surface);
    sandboxRenderMock.mockImplementation(
      (_source, { themeVariables }) =>
        `<svg xmlns="http://www.w3.org/2000/svg" class="${svgClass}">` +
        `<style>.edgeLabel rect{opacity:0.5;fill:${String(themeVariables.edgeLabelBackground)}}</style>` +
        '<g class="edgeLabel"><rect class="background" width="40" height="16"/><text>yes</text></g></svg>'
    );
    renderMessageHtml(
      `<pre><code class="language-mermaid">${source.replaceAll('>', '&gt;')}</code></pre>`
    );
    const diagram = await screen.findByRole('region', { name: 'Mermaid diagram' });
    // jsdom does not apply stylesheets embedded in SVG.
    render(<style>{diagram.querySelector('style')?.textContent}</style>);
    const background = getComputedStyle(diagram.querySelector('.edgeLabel rect.background')!);
    expect(background.fill).toBe('rgb(18, 52, 86)');
    expect(background.opacity).toBe('1');
  });

  it('toggles between Diagram and Source views while keeping Copy working in both', async () => {
    const source = 'sequenceDiagram\n  Alice->>Bob: Hi';
    sandboxRenderMock.mockResolvedValue(sampleSvg('Alice to Bob'));
    clipboardMocks.copyToClipboard.mockResolvedValue(true);

    renderMessageHtml(
      '<pre><code class="language-mermaid">sequenceDiagram\n  Alice-&gt;&gt;Bob: Hi</code></pre>'
    );

    fireEvent.click(await diagramTrigger());
    expect(viewerImage()).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Wrap lines' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show source' }));
    expect(viewerImage()).toBeNull();
    expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Wrap lines' })).toBeTruthy();
    expect(screen.getByText(/Alice->>Bob: Hi/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await waitFor(() => {
      expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith(source);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Show diagram' }));
    await diagramTrigger();
    expect(viewerImage()).toBeNull();
  });

  it('folds failed edits without leaving stale SVG or zoom', async () => {
    sandboxRenderMock.mockImplementation(async (text) => {
      if (text.endsWith('-->')) throw new Error('Parse error');
      return sampleSvg(text.includes('C') ? 'A B C' : 'A B');
    });

    const makeTree = (src: string) => {
      const options = getReactCustomHtmlParser({} as MatrixClient, undefined, {
        linkifyOpts: LINKIFY_OPTS,
      });
      return <div>{parse(`<pre><code class="language-mermaid">${src}</code></pre>`, options)}</div>;
    };

    const view = render(makeTree('graph TD\n  A --&gt; B'));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Mermaid diagram' }).innerHTML).toContain('A B');
    });
    fireEvent.click(await diagramTrigger());
    expect(viewerImage()).not.toBeNull();

    // Editing to invalid syntax clears the stale SVG immediately and folds the source.
    view.rerender(makeTree('graph TD\n  A --&gt; B\n  B --&gt;'));
    expect(viewerImage()).toBeNull();
    await screen.findByRole('button', { name: 'Diagram unavailable' });
    expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull();
    expect(view.container.querySelector('code')?.textContent).toContain('B -->');

    // Fixing the edit renders the updated diagram.
    view.rerender(makeTree('graph TD\n  A --&gt; B\n  B --&gt; C'));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Mermaid diagram' }).innerHTML).toContain('A B C');
    });
    expect(viewerImage()).toBeNull();
  });

  it('shows Source view automatically when searchMatch is true and returns to Diagram when search clears', async () => {
    sandboxRenderMock.mockResolvedValue(sampleSvg('Payment flow'));

    const makeTree = (regex?: RegExp) => {
      const options = getReactCustomHtmlParser({} as MatrixClient, undefined, {
        linkifyOpts: LINKIFY_OPTS,
        highlightRegex: regex,
      });
      return (
        <div>
          {parse(
            '<pre><code class="language-mermaid">graph LR\n  Pay --&gt; Done</code></pre>',
            options
          )}
        </div>
      );
    };

    const view = render(makeTree(/Pay/gi));
    expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull();
    expect(view.container.querySelector('.highlightText')?.textContent).toBe('Pay');
    expect(sandboxRenderMock).not.toHaveBeenCalled();

    view.rerender(makeTree(undefined));
    fireEvent.click(await diagramTrigger());
    expect(viewerImage()).not.toBeNull();
    view.rerender(makeTree(/Pay/gi));
    expect(viewerImage()).toBeNull();
    view.rerender(makeTree(undefined));
    await diagramTrigger();
    expect(viewerImage()).toBeNull();
  });

  it('re-renders with updated darkMode and computed palette themeVariables on applyAppTheme', async () => {
    sandboxRenderMock.mockImplementation((_src, theme) =>
      sampleSvg(theme.darkMode ? 'dark' : 'light')
    );

    const primaryVar = /^var\((--[\w-]+)/.exec(color.Primary.Main)?.[1];
    renderMessageHtml('<pre><code class="language-mermaid">graph LR\n  X --&gt; Y</code></pre>');

    await waitFor(() => {
      expect(sandboxRenderMock).toHaveBeenCalledTimes(1);
    });
    expect(sandboxRenderMock).toHaveBeenLastCalledWith(
      'graph LR\n  X --> Y',
      expect.objectContaining({ darkMode: false })
    );
    fireEvent.click(await diagramTrigger());
    const image = screen.getByRole('img', { name: 'Mermaid diagram' });
    const initialSrc = image.getAttribute('src');

    act(() => {
      if (primaryVar) document.body.style.setProperty(primaryVar, '#7aa2f7');
      applyAppTheme(MidnightTheme);
    });

    await waitFor(() => {
      expect(sandboxRenderMock).toHaveBeenCalledTimes(2);
      expect(image.getAttribute('src')).not.toBe(initialSrc);
    });
    expect(viewerImage()).toBe(image);
    expect(sandboxRenderMock).toHaveBeenLastCalledWith(
      'graph LR\n  X --> Y',
      expect.objectContaining({
        darkMode: true,
        themeVariables: expect.objectContaining({
          darkMode: true,
          ...(primaryVar ? { primaryBorderColor: '#7aa2f7' } : {}),
        }),
      })
    );
    expect(screen.getByRole('region', { name: 'Mermaid diagram' }).innerHTML).toContain('dark');
  });

  it('serializes concurrent renderMermaidDiagram calls and recovers after a rejection', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;

    sandboxRenderMock.mockImplementation(async (text, theme) => {
      order.push(`start:${text}:${theme.darkMode ? 'dark' : 'light'}`);
      if (text === 'first') {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        order.push('end:first');
        throw new Error('first failed');
      }
      order.push(`end:${text}`);
      return sampleSvg(text);
    });

    const lightTheme = readMermaidTheme();
    document.documentElement.dataset.themeKind = 'dark';
    const darkTheme = readMermaidTheme();

    const p1 = renderMermaidDiagram('first', lightTheme);
    const p2 = renderMermaidDiagram('second', darkTheme);

    await waitFor(() => {
      expect(order).toEqual(['start:first:light']);
    });

    releaseFirst();
    await expect(p1).rejects.toThrow('first failed');
    expect(await p2).toContain('second');
    expect(order).toEqual(['start:first:light', 'end:first', 'start:second:dark', 'end:second']);
  });

  it('repairs missing xmlns:xlink and unwraps diagram links into inert groups', async () => {
    const mermaidLinkSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">' +
      '<a xlink:href="https://example.com/docs" target="_blank" class="clickable">' +
      '<rect width="80" height="30"/><text>Docs node</text></a></svg>';

    const cleaned = sanitizeMermaidSvg(mermaidLinkSvg);
    expect(cleaned).not.toBeNull();
    expect(cleaned).toContain('Docs node');
    expect(cleaned).not.toMatch(/<a\b|\bhref=|\bxlink:href=/i);

    sandboxRenderMock.mockResolvedValue(mermaidLinkSvg);
    renderMessageHtml(
      '<pre><code class="language-mermaid">flowchart LR\n  A --&gt; B</code></pre>'
    );

    const diagram = await screen.findByRole('region', { name: 'Mermaid diagram' });
    expect(diagram.textContent).toContain('Docs node');
    expect(diagram.querySelector('a')).toBeNull();
    expect(diagram.querySelector('[href], [xlink\\:href]')).toBeNull();
  });

  it('falls back to Source when Mermaid emits non-empty foreignObject and strips empty ones', async () => {
    const emptyFoSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40">' +
      '<foreignObject width="0" height="0">   </foreignObject><text>OK</text></svg>';
    const cleanedEmpty = sanitizeMermaidSvg(emptyFoSvg);
    expect(cleanedEmpty).not.toBeNull();
    expect(cleanedEmpty).toContain('OK');
    expect(cleanedEmpty).not.toContain('foreignObject');

    const katexFoSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40">' +
      '<foreignObject width="60" height="20"><span xmlns="http://www.w3.org/1999/xhtml">x=2</span></foreignObject></svg>';
    expect(sanitizeMermaidSvg(katexFoSvg)).toBeNull();

    sandboxRenderMock.mockResolvedValue(katexFoSvg);
    renderMessageHtml(
      '<pre><code class="language-mermaid">sequenceDiagram\n  Alice-&gt;&gt;Bob: $$x=2$$</code></pre>'
    );

    await screen.findByRole('button', { name: 'Diagram unavailable' });
    expect(screen.queryByRole('region', { name: 'Mermaid diagram' })).toBeNull();
  });

  it('strips scripts, event handlers, external use refs, and unsafe CSS while preserving internal SVG refs', async () => {
    const hostileSvg = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" onload="alert(1)">',
      '<style>@import url("https://evil.example/x.css"); .node{fill:url(#grad);background:url(https://evil.example/leak.png);}</style>',
      '<script>alert("xss")</script>',
      '<g onclick="steal()">',
      '<a href="javascript:alert(3)"><text>Label kept</text></a>',
      '<use href="#valid-marker"/>',
      '<use xlink:href="https://evil.example/sprite.svg#icon"/>',
      '<g srcset="https://evil.example/s.png 1x" background="https://evil.example/b.png"/>',
      '<rect fill="url(https://evil.example/attr.png)" stroke="url(#stroke-grad)" width="10" height="10"/>',
      '<rect style="background:url(\\68ttps://evil.example/esc.png);fill:u\\72l(https://evil.example/esc2.png)" width="5" height="5"/>',
      `<rect style="background-image:image-set('https://evil.example/set.png' 1x)" width="5" height="5"/>`,
      '<path style="marker-end:url(#arrow);fill:url(https://evil.example/p.png)" d="M0 0 L10 10"/>',
      '</g>',
      '</svg>',
    ].join('');

    const cleaned = sanitizeMermaidSvg(hostileSvg);
    expect(cleaned).not.toBeNull();
    expect(cleaned).not.toMatch(/<script|onload|onclick|javascript:|@import|evil\.example|<a\b/);
    expect(cleaned).toContain('Label kept');
    expect(cleaned).toContain('url(#grad)');
    expect(cleaned).toContain('url(#arrow)');
    expect(cleaned).toContain('url(#stroke-grad)');
    expect(cleaned).toContain('#valid-marker');

    sandboxRenderMock.mockResolvedValue(hostileSvg);
    renderMessageHtml('<pre><code class="language-mermaid">graph TD\n  A --&gt; B</code></pre>');

    const diagram = await screen.findByRole('region', { name: 'Mermaid diagram' });
    expect(diagram.querySelector('script, a, [onload], [onclick], [onerror]')).toBeNull();
    expect(diagram.textContent).toContain('Label kept');
  });
});

const syntax = { error: 'Parse error on line 2:\nExpected a node' };
const failSyntax = () => sandboxRenderMock.mockRejectedValue(syntax);
const AGENT = '@mindroom_diagrams:example.org';
const VIEWER = '@viewer:example.org';
const ROOM = '!room:example.org';
const EVENT = '$diagram';
const basicSource = 'graph TD\n  broken -->';
const block = (source: string) =>
  `<pre><code class="language-mermaid">${sanitizeText(source)}</code></pre>`;
const ask = () => screen.getByRole('button', { name: 'Ask to fix' });
const unfolded = () => screen.findByText('Showing source');
const folded = () => screen.findByRole('button', { name: 'Diagram unavailable' });
const advance = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

const actionFixture = () => {
  const live = { join: 'join', canSend: true, redacted: false, tombstoned: false };
  const redactedEdits = new Set<string>();
  const makeEvent = (content: Record<string, unknown> = {}) =>
    new MatrixEvent({
      type: 'm.room.message',
      sender: AGENT,
      event_id: EVENT,
      room_id: ROOM,
      content,
    });
  let event = makeEvent();
  vi.spyOn(event, 'isRedacted').mockImplementation(() => live.redacted);
  const echo = makeEvent();
  echo.setStatus(EventStatus.NOT_SENT);
  const cancelPendingEvent = vi.fn();
  const room = {
    roomId: ROOM,
    myUserId: VIEWER,
    getMyMembership: () => 'join',
    getMember: () => ({ membership: live.join, rawDisplayName: 'Diagrams <Agent>' }),
    currentState: { maySendEvent: () => live.canSend, getStateEvents: () => [] },
    getLiveTimeline: () => ({
      getState: () => ({
        getStateEvents: (type: string) =>
          type === 'm.room.power_levels' && !live.canSend
            ? new MatrixEvent({ content: { events_default: 50 } })
            : type === 'm.room.tombstone' && live.tombstoned
              ? new MatrixEvent({ content: {} })
              : null,
      }),
    }),
    redactedBundledEdits: redactedEdits,
    getEventForTxnId: (id: string) => (id === 'txn-1' ? echo : undefined),
    findEventById: (id: string) => (id === EVENT ? event : undefined),
  } as unknown as Room;
  const sendMessage = vi
    .fn<(roomId: string, content: Record<string, unknown>, txnId: string) => Promise<unknown>>()
    .mockResolvedValue({ event_id: '$sent' });
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    getUserId: () => VIEWER,
    getRoom: (roomId: string) => (roomId === ROOM ? room : null),
    makeTxnId: () => 'txn-1',
    cancelPendingEvent,
    sendMessage,
  }) as unknown as MatrixClient;
  const makeActionTree = (children: ReactNode, options: ToolCallMessage = {}) => (
    <MatrixClientProvider value={client}>
      <ToolCallMessageContext value={{ roomId: ROOM, eventId: EVENT, sender: AGENT, ...options }}>
        {children}
      </ToolCallMessageContext>
    </MatrixClientProvider>
  );
  const makeTree = (
    source = basicSource,
    options: ToolCallMessage & { highlightRegex?: RegExp } = {}
  ) =>
    makeActionTree(
      parse(
        block(source),
        getReactCustomHtmlParser(client, undefined, {
          linkifyOpts: LINKIFY_OPTS,
          highlightRegex: options.highlightRegex,
        })
      ),
      options
    );
  return {
    makeTree,
    makeActionTree,
    makeEvent,
    client,
    live,
    echo,
    sendMessage,
    cancelPendingEvent,
    redactedEdits,
    emitter,
    setEvent: (next: MatrixEvent) => {
      event = next;
    },
  };
};

it('requests a non-Mermaid fix only for the current diagnostic', async () => {
  const { makeActionTree, sendMessage } = actionFixture();
  const tree = (diagnostic: string) =>
    makeActionTree(
      <AskAgentToFix
        source="enabled ="
        diagnostic={diagnostic}
        prompt="Please fix this configuration."
        summary="Configuration details"
        tooLargeMessage="This configuration is too large to send."
      />
    );
  vi.useFakeTimers();
  const view = render(tree('Invalid value'));
  fireEvent.click(ask());
  view.rerender(tree('Missing value'));
  await advance(2500);
  expect(sendMessage).not.toHaveBeenCalled();

  fireEvent.click(ask());
  await advance(2500);
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
    ROOM,
    expect.objectContaining({
      body: expect.stringContaining(`${AGENT} Please fix this configuration.`),
      formatted_body: expect.stringContaining(
        '<details><summary>Configuration details</summary><pre><code>enabled =</code></pre>' +
          '<pre>Missing value</pre></details>'
      ),
    }),
    'txn-1'
  );
});

describe('unavailable Mermaid diagrams', () => {
  it.each([
    [syntax, 'syntax'],
    [{ error: 'Lexical error on line 4. Unrecognized text.' }, 'syntax'],
    [{ error: 'Parsing failed: unexpected token', errorName: 'MermaidParseError' }, 'syntax'],
    [{ error: 'Parsing failed:\nLexer error on line 3: unexpected token' }, 'syntax'],
    [
      {
        error:
          "Parsing failed:  Parse error on line ?, column ?: Expecting token of type ';' but found ``.",
        errorName: 'Error',
      },
      'syntax',
    ],
    [{ ...syntax, errorName: 'TypeError' }, 'render'],
    [{ error: 'Too many edges' }, 'render'],
  ])('classifies a sandbox reply %j as %s', async (reply, kind) => {
    sandboxRenderMock.mockRejectedValue(reply);
    const render = renderMermaidDiagram('graph TD', readMermaidTheme());
    if (kind === 'syntax') {
      await expect(render).rejects.toBeInstanceOf(MermaidSyntaxError);
    } else {
      await expect(render).rejects.not.toBeInstanceOf(MermaidSyntaxError);
    }
  });

  it.each(['sandbox', 'load', 'timeout', 'invalid_svg', 'render'])(
    'tags a %s failure without making it syntax',
    async (kind) => {
      if (kind === 'sandbox') vi.stubGlobal('MessageChannel', undefined);
      if (kind === 'load') sandboxDriver.boot.loaded = false;
      if (kind === 'timeout') {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        sandboxDriver.boot.enabled = false;
      }
      if (kind === 'invalid_svg') sandboxRenderMock.mockResolvedValue('<div/>');
      if (kind === 'render')
        sandboxRenderMock.mockImplementation(() => {
          resetMermaidSandbox();
          return sampleSvg('ignored');
        });
      const result = expect(
        renderMermaidDiagram('graph TD', readMermaidTheme())
      ).rejects.not.toBeInstanceOf(MermaidSyntaxError);
      if (kind === 'timeout') await advance(15_000);
      await result;
    }
  );

  it('keeps preprocessed parser lines in Technical details and lets Find reveal the exact source', async () => {
    const source = 'graph TD\n%% stripped before parsing\n  broken -->';
    failSyntax();
    const { container } = renderMessageHtml(
      `<div data-message-id="${EVENT}"><div data-find-searchable="body">${block(source)}</div></div>`
    );
    const toggle = await folded();
    const drawer = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(drawer?.querySelector('code')?.textContent).toBe(source);
    expect((drawer as HTMLDetailsElement | null)?.open).toBe(false);
    for (const chrome of ['Diagram unavailable', 'mermaid']) {
      expect(collectPaneFindRanges(container, chrome, undefined).all).toEqual([]);
    }
    const { activeRange } = collectPaneFindRanges(container, 'broken', {
      eventId: EVENT,
      field: 'body',
      occurrenceInField: 0,
      occurrenceInEvent: 0,
    });
    act(() => revealActiveRangeDetails(activeRange));
    await waitFor(() => expect(toggle.getAttribute('aria-expanded')).toBe('true'));
    expect(screen.getByText('This diagram has a syntax error.')).toBeTruthy();
    const tech = screen.getByText('Technical details').closest('details');
    expect(tech?.open).toBe(false);
    expect(tech?.querySelector('pre')?.textContent).toBe(syntax.error);
    expect(collectPaneFindRanges(container, 'Expected a node', undefined).all).toEqual([]);
    const wrap = screen.getByRole('button', { name: 'Wrap lines' });
    const wasWrapped = wrap.getAttribute('aria-pressed') === 'true';
    fireEvent.click(wrap);
    expect(wrap.getAttribute('aria-pressed')).toBe(String(!wasWrapped));
    clipboardMocks.copyToClipboard.mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await waitFor(() => expect(clipboardMocks.copyToClipboard).toHaveBeenCalledWith(source));
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it.each([
    ['human', { sender: '@person:example.org' }],
    ['router', { sender: '@mindroom_router:example.org' }],
    ['viewer', { sender: VIEWER }],
    ['passive', { passive: true }],
    ['read-only', { readOnly: true }],
    ['unacknowledged event', { eventId: '~diagram' }],
    ['incomplete', { incompleteAgentReply: true }],
    ['departed', {}],
    ['no send permission', {}],
    ['tombstoned room', {}],
    ['redacted', {}],
    ['non-syntax', {}],
  ] as const)('does not offer Ask to fix for %s', async (reason, options) => {
    const { makeTree, live } = actionFixture();
    if (reason === 'departed') live.join = 'leave';
    if (reason === 'no send permission') live.canSend = false;
    if (reason === 'tombstoned room') live.tombstoned = true;
    if (reason === 'redacted') live.redacted = true;
    if (reason === 'non-syntax')
      sandboxRenderMock.mockRejectedValue(new Error('Unknown renderer exception'));
    else failSyntax();
    render(makeTree(basicSource, options));
    await folded();
    expect(screen.queryByRole('button', { name: 'Ask to fix' })).toBeNull();
  });

  it('keeps a streaming failure unfolded without a send action', async () => {
    failSyntax();
    render(actionFixture().makeTree(basicSource, { streaming: true }));
    await unfolded();
    expect(screen.getByRole('button', { name: 'Wrap lines' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask to fix' })).toBeNull();
  });

  it.each([
    'Undo',
    'Escape',
    'unmount',
    'whitespace edit',
    'eligibility change',
    'live redaction',
    'live permission change',
    'client deactivated',
  ])('does not send after %s', async (reason) => {
    failSyntax();
    const { makeTree, sendMessage, live, client } = actionFixture();
    const view = render(makeTree());
    await folded();
    vi.useFakeTimers();
    fireEvent.click(ask());
    await advance(2499);
    expect(sendMessage).not.toHaveBeenCalled();
    const undo = screen.getByRole('button', { name: 'Undo' });
    if (reason === 'Undo') fireEvent.click(undo);
    if (reason === 'Escape') {
      expect(document.activeElement).toBe(undo);
      expect(fireEvent.keyDown(undo, { key: 'Escape' })).toBe(false);
    }
    if (reason === 'unmount') view.unmount();
    if (reason === 'whitespace edit') view.rerender(makeTree(`  ${basicSource}  `));
    if (reason === 'eligibility change') view.rerender(makeTree(basicSource, { readOnly: true }));
    if (reason === 'live redaction') live.redacted = true;
    if (reason === 'live permission change') live.canSend = false;
    if (reason === 'client deactivated') markClientDeactivated(client);
    await advance(1);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('leaves Escape outside the focused Undo button available to the surrounding UI', async () => {
    failSyntax();
    const { makeTree, sendMessage } = actionFixture();
    render(makeTree());
    const disclosure = await folded();
    vi.useFakeTimers();
    fireEvent.click(ask());
    disclosure.focus();
    expect(fireEvent.keyDown(disclosure, { key: 'Escape' })).toBe(true);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
    await advance(2500);
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it.each([undefined, '$thread'])(
    'pins an exact, inert repair request to the original reply (thread %s)',
    async (threadId) => {
      const parserText = 'Parse error on line 2:\n</details><a> @room `';
      sandboxRenderMock.mockRejectedValue({ ...syntax, error: parserText });
      const source =
        '  graph TD\n  broken --> </details><a href="https://matrix.to/#/@other:example.org"> @room @other:example.org\n````mermaid\n  ';
      const { makeTree, sendMessage } = actionFixture();
      render(makeTree(source, { threadId }));
      await folded();
      vi.useFakeTimers();
      fireEvent.click(ask());
      await advance(2499);
      expect(sendMessage).not.toHaveBeenCalled();
      await advance(1);
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
        ROOM,
        expect.objectContaining({
          'm.mentions': { user_ids: [AGENT] },
          'm.relates_to': {
            'm.in_reply_to': { event_id: EVENT },
            ...(threadId
              ? { event_id: threadId, rel_type: 'm.thread', is_falling_back: false }
              : {}),
          },
        }),
        'txn-1'
      );
      const content = sendMessage.mock.calls[0]![1];
      const html = new DOMParser().parseFromString(String(content.formatted_body), 'text/html');
      const details = html.querySelector('details');
      expect(details?.querySelector('pre > code')?.textContent).toBe(source);
      expect(details?.textContent).toContain(parserText);
      expect(details?.textContent).not.toContain('Line 2:');
      expect(details?.open).toBe(false);
      expect(html.querySelectorAll('a')).toHaveLength(1);
      expect(html.querySelector('.language-mermaid')).toBeNull();
      expect(content.body).toContain(`\n\`\`\`\`\`\n${source}\n\`\`\`\`\``);
      expect(screen.getByText('Requested')).toBeTruthy();
    }
  );

  it('does not send or truncate a source that exceeds Matrix size limits', async () => {
    failSyntax();
    const { makeTree, sendMessage } = actionFixture();
    render(makeTree('x'.repeat(40_001)));
    await folded();
    vi.useFakeTimers();
    fireEvent.click(ask());
    await advance(2500);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/too large/i);
  });

  it('discards the failed echo before offering an explicit Retry', async () => {
    failSyntax();
    const { makeTree, sendMessage, cancelPendingEvent, echo } = actionFixture();
    sendMessage.mockRejectedValueOnce(new Error('offline'));
    render(makeTree());
    await folded();
    vi.useFakeTimers();
    fireEvent.click(ask());
    await advance(2500);
    expect(cancelPendingEvent).toHaveBeenCalledExactlyOnceWith(echo);
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(2500);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Requested')).toBeTruthy();
  });

  it.each(['stream-only synced edit', 'new synced edit', 'new thread edit', 'redacted edit'])(
    'checks the displayed revision against %s before sending',
    async (change) => {
      failSyntax();
      const fixture = actionFixture();
      const streamOnly = change === 'stream-only synced edit';
      const reply = (source: string, status = 'completed', stream = streamOnly) => ({
        msgtype: 'm.text',
        body: source,
        format: 'org.matrix.custom.html',
        formatted_body: block(source),
        ...(stream
          ? { 'io.mindroom.stream_status': status }
          : { 'io.mindroom.ai_run': { version: 1, status } }),
      });
      const synced = change.endsWith('synced edit');
      const event = fixture.makeEvent(reply('initial', synced ? 'running' : 'completed'));
      fixture.setEvent(event);
      const edit = (id: string, ts: number, content: ReturnType<typeof reply>) =>
        new MatrixEvent({
          type: 'm.room.message',
          event_id: id,
          origin_server_ts: ts,
          room_id: ROOM,
          sender: AGENT,
          content: {
            ...content,
            'm.new_content': content,
            'm.relates_to': { rel_type: 'm.replace', event_id: EVENT },
          },
        });
      const shown = edit('$first-edit', 10, reply(basicSource));
      const relations = streamOnly
        ? [edit('$running-edit', 5, reply('partial', 'running', false))]
        : [];
      const timelineSet = {
        relations: { getChildEventsForEvent: () => ({ getRelations: () => relations }) },
      } as unknown as Pick<EventTimelineSet, 'relations'>;
      const keep = keepSyncedEdits(fixture.client);
      try {
        if (synced) fixture.emitter.emit(ClientEvent.Event, shown);
        else relations.push(shown);
        expect(event.replacingEvent()).toBeNull();
        const editedEvent = getEditedEvent(EVENT, event, timelineSet);
        if (streamOnly) {
          expect(editedEvent?.getId()).toBe(shown.getId());
          expect(editedEvent?.event).toBe(shown.event);
          expect(shown.getContent()['m.new_content']).toEqual(reply(basicSource));
          expect(getLatestMessageContent(event, editedEvent)).toMatchObject({
            [BORROWED_AI_RUN_KEY]: true,
            'io.mindroom.ai_run': { status: 'running' },
            'io.mindroom.stream_status': 'completed',
          });
        } else {
          expect(editedEvent).toBe(shown);
        }
        render(
          <ClientConfigProvider value={{}}>
            <MatrixClientProvider value={fixture.client}>
              <RenderMessageContent
                mEvent={event}
                editedEvent={editedEvent}
                editTimelineSet={timelineSet}
                eventId={EVENT}
                roomId={ROOM}
                threadId="$thread"
                displayName="Diagrams"
                msgType="m.text"
                ts={0}
                getContent={() => getLatestMessageContent(event, editedEvent) as never}
                htmlReactParserOptions={getReactCustomHtmlParser(fixture.client, ROOM, {
                  linkifyOpts: LINKIFY_OPTS,
                })}
                linkifyOpts={LINKIFY_OPTS}
              />
            </MatrixClientProvider>
          </ClientConfigProvider>
        );
        await folded();
        vi.useFakeTimers();
        fireEvent.click(ask());
        if (change === 'new thread edit')
          relations.push(edit('$second-edit', 20, reply('new source')));
        if (change === 'new synced edit')
          fixture.emitter.emit(ClientEvent.Event, edit('$second-edit', 20, reply('new source')));
        if (change === 'redacted edit') fixture.redactedEdits.add('$first-edit');
        await advance(2500);
        expect(fixture.sendMessage).toHaveBeenCalledTimes(streamOnly ? 1 : 0);
      } finally {
        keep();
        keepSyncedEdits(fixture.client)();
      }
    }
  );

  it.each(['pending', 'failed'])(
    'blocks repair when decryption of a newer edit is %s',
    async (state) => {
      failSyntax();
      const { makeTree, sendMessage } = actionFixture();
      const edits: MatrixEvent[] = [];
      const timelineSet = {
        relations: { getChildEventsForEvent: () => ({ getRelations: () => edits }) },
      } as unknown as Pick<EventTimelineSet, 'relations'>;
      const newer = new MatrixEvent({
        type: 'm.room.encrypted',
        event_id: '$encrypted-edit',
        origin_server_ts: 10,
        room_id: ROOM,
        sender: AGENT,
        content: {
          algorithm: 'm.megolm.v1.aes-sha2',
          ciphertext: 'unreadable',
          'm.relates_to': { rel_type: 'm.replace', event_id: EVENT },
        },
      });
      if (state === 'failed') {
        await newer.attemptDecryption({
          decryptEvent: async () => {
            throw new Error('missing key');
          },
        } as never);
      }
      const tree = () => makeTree(basicSource, { editTimelineSet: timelineSet });
      const view = render(tree());
      await folded();
      vi.useFakeTimers();
      fireEvent.click(ask());
      edits.push(newer);
      await advance(2500);
      expect(sendMessage).not.toHaveBeenCalled();
      view.rerender(tree());
      expect(screen.queryByRole('button', { name: 'Ask to fix' })).toBeNull();
    }
  );

  it('keeps the previous diagram visible but cannot repair it while a new sidecar edit loads', async () => {
    failSyntax();
    const { client, makeEvent, setEvent } = actionFixture();
    const preview = (name: string) => ({
      msgtype: 'm.file',
      body: '',
      url: `mxc://example.org/${name}`,
      'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
    });
    const sidecar = (source: string) => ({
      msgtype: 'm.text',
      body: source,
      format: 'org.matrix.custom.html',
      formatted_body: block(source),
    });
    let resolveNextSidecar!: (content: Record<string, unknown>) => void;
    const nextSidecar = new Promise<Record<string, unknown>>((resolve) => {
      resolveNextSidecar = resolve;
    });
    using hydrate = vi.spyOn(attachmentRepository, 'hydrateCachedLongText');
    hydrate.mockResolvedValueOnce(sidecar(basicSource)).mockReturnValueOnce(nextSidecar);
    const event = makeEvent(preview('first'));
    setEvent(event);
    const replacement = preview('second');
    const edit = new MatrixEvent({
      type: 'm.room.message',
      event_id: '$sidecar-edit',
      origin_server_ts: 10,
      room_id: ROOM,
      sender: AGENT,
      content: {
        ...replacement,
        'm.new_content': replacement,
        'm.relates_to': { rel_type: 'm.replace', event_id: EVENT },
      },
    });
    const edits: MatrixEvent[] = [];
    const timelineSet = {
      relations: { getChildEventsForEvent: () => ({ getRelations: () => edits }) },
    } as unknown as Pick<EventTimelineSet, 'relations'>;
    const parser = getReactCustomHtmlParser(client, ROOM, { linkifyOpts: LINKIFY_OPTS });
    const tree = (editedEvent?: MatrixEvent) => (
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={client}>
          <RenderMessageContent
            mEvent={event}
            editedEvent={editedEvent}
            editTimelineSet={timelineSet}
            displayName="Diagrams"
            msgType="m.file"
            ts={0}
            getContent={() => getLatestMessageContent(event, editedEvent) as never}
            htmlReactParserOptions={parser}
            linkifyOpts={LINKIFY_OPTS}
          />
        </MatrixClientProvider>
      </ClientConfigProvider>
    );
    const view = render(tree());
    await screen.findByRole('button', { name: 'Ask to fix' });
    edits.push(edit);
    view.rerender(tree(edit));
    expect(screen.getByRole('button', { name: 'Diagram unavailable' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Ask to fix' })).toBeNull();

    await act(async () => resolveNextSidecar(sidecar('graph LR\n  other -->')));
    expect(await screen.findByRole('button', { name: 'Ask to fix' })).toBeTruthy();
  });

  it('targets only the selected block of a finished reply, not a regenerated streaming revision', async () => {
    failSyntax();
    const { makeEvent, client, sendMessage } = actionFixture();
    const second = '  graph LR\n  different -->\n\n';
    const content = {
      msgtype: 'm.text',
      body: 'Diagrams',
      format: 'org.matrix.custom.html',
      formatted_body: block(basicSource) + block(second),
      'io.mindroom.ai_run': { version: 1, status: 'completed' },
    };
    const event = makeEvent(content);
    const parser = getReactCustomHtmlParser(client, undefined, { linkifyOpts: LINKIFY_OPTS });
    const tree = (status: string, highlightRegex?: RegExp, canvasAsNotice?: boolean) => (
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={client}>
          <RenderMessageContent
            mEvent={event}
            eventId={EVENT}
            roomId={ROOM}
            displayName="Diagrams"
            msgType="m.text"
            ts={1000}
            getContent={() => ({ ...content, 'io.mindroom.stream_status': { status } }) as never}
            highlightRegex={highlightRegex}
            canvasAsNotice={canvasAsNotice}
            htmlReactParserOptions={parser}
            linkifyOpts={LINKIFY_OPTS}
          />
        </MatrixClientProvider>
      </ClientConfigProvider>
    );
    const view = render(tree('streaming'));
    expect(await screen.findAllByText('Showing source')).not.toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Ask to fix' })).toBeNull();
    view.rerender(tree('completed', /unmatched/i));
    expect(screen.queryByRole('button', { name: 'Ask to fix' })).toBeNull();
    view.rerender(tree('completed', undefined, true));
    await screen.findAllByRole('button', { name: 'Diagram unavailable' });
    expect(screen.queryByRole('button', { name: 'Ask to fix' })).toBeNull();
    view.rerender(tree('completed'));
    const [, secondAsk] = await waitFor(() => {
      const actions = screen.getAllByRole('button', { name: 'Ask to fix' });
      expect(actions).toHaveLength(2);
      return actions;
    });
    expect(
      within(secondAsk!.parentElement!).getByRole('button', { name: 'Diagram unavailable' })
    ).toBeTruthy();
    vi.useFakeTimers();
    fireEvent.click(secondAsk!);
    await advance(2500);
    const sent = sendMessage.mock.calls[0]?.[1];
    const doc = new DOMParser().parseFromString(String(sent?.formatted_body), 'text/html');
    expect(doc.querySelector('pre code')?.textContent).toBe(second);
    expect(doc.querySelectorAll('pre code')).toHaveLength(1);
  });
});
