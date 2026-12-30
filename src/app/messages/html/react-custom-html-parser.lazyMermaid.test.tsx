// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import parse from 'html-react-parser';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { copyToClipboard } from '../../lib/dom';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from './react-custom-html-parser';

vi.mock('../../lib/dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/dom')>()),
  copyToClipboard: vi.fn().mockResolvedValue(true),
}));
vi.mock('./MermaidBlock', () => {
  throw new TypeError('Failed to fetch dynamically imported module');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('keeps searchable, copyable Mermaid source while the diagram chunk loads and offline', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const options = getReactCustomHtmlParser({} as MatrixClient, undefined, {
    linkifyOpts: LINKIFY_OPTS,
    highlightRegex: /Pay/i,
  });
  const source = 'graph LR\n  Pay --> Done';
  const { container } = render(
    <>
      {parse(
        '<pre><code class="language-mermaid">graph LR\n  Pay --&gt; Done</code></pre>',
        options
      )}
    </>
  );
  const expectSource = () => {
    expect(container.querySelector('code')?.textContent).toBe(source);
    expect(container.querySelector('code span')?.textContent).toBe('Pay');
    return screen.getByRole('button', { name: 'Copy code' });
  };
  expectSource();
  expect(warn).not.toHaveBeenCalled();

  await act(async () => vi.dynamicImportSettled());
  expect(warn).toHaveBeenCalledOnce();
  await act(async () => fireEvent.click(expectSource()));
  expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith(source);
});
