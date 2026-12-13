// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it } from 'vitest';
import { parseHtml } from '../../rich-text/parseHtml';
import { sanitizeCustomHtml } from '../../rich-text/sanitize';
import { isDisclosureRevealActive } from '../../ui/disclosureReveal';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from './react-custom-html-parser';

afterEach(cleanup);

it('keeps native summaries and preserves rich disclosure content without decoration nodes', () => {
  const mx = { getUserId: () => '@reader:example.org' } as unknown as MatrixClient;
  const opts = getReactCustomHtmlParser(mx, undefined, { linkifyOpts: LINKIFY_OPTS });
  const html = [
    '<details open><summary>Read <em>more</em></summary>',
    'Leading text.',
    '<p>See the <a href="https://example.org/guide">guide</a>.</p>',
    '<ul><li>Run <code>preview</code>.</li></ul>',
    '<details><summary>More notes</summary>Nested text.</details>',
    '<details>With a browser-provided label.</details>',
    'Trailing text.</details>',
  ].join('');
  const { container } = render(<>{parseHtml(sanitizeCustomHtml(html), opts)}</>);

  const [outer, nested, implicit] = container.querySelectorAll('details');
  expect(outer?.open).toBe(true);
  const summary = outer?.querySelector(':scope > summary');
  expect(summary?.textContent).toBe('Read more');
  expect(summary?.querySelector('em')?.textContent).toBe('more');

  const body = summary?.nextElementSibling;
  expect(body?.firstChild?.textContent).toBe('Leading text.');
  expect(body?.lastChild?.textContent).toBe('Trailing text.');
  expect(body?.querySelector('p a[href="https://example.org/guide"]')?.textContent).toBe('guide');
  expect(body?.querySelector('ul li code')?.textContent).toBe('preview');
  expect(nested?.querySelector(':scope > summary')?.textContent).toBe('More notes');
  expect(nested?.open).toBe(false);
  expect(implicit?.querySelector('summary')).toBeNull();
  expect(implicit?.textContent).toBe('With a browser-provided label.');
});

it('opens a message disclosure without scheduling a scroll reveal', () => {
  const mx = { getUserId: () => '@reader:example.org' } as unknown as MatrixClient;
  const opts = getReactCustomHtmlParser(mx, undefined, { linkifyOpts: LINKIFY_OPTS });
  const html = '<details><summary>Release notes</summary><p>Sample changes.</p></details>';
  const { container } = render(
    <div style={{ blockSize: 300, overflowY: 'auto' }}>
      {parseHtml(sanitizeCustomHtml(html), opts)}
    </div>
  );
  const scroller = container.querySelector('div')!;
  const details = scroller.querySelector('details')!;
  const summary = details.querySelector('summary')!;
  scroller.scrollTop = 100;
  expect(details.open).toBe(false);

  act(() => {
    summary.click();
    // Dispatch the deferred toggle synchronously to check before a reveal frame could run.
    details.dispatchEvent(new Event('toggle'));
  });

  expect(details.open).toBe(true);
  expect(isDisclosureRevealActive(scroller)).toBe(false);
  expect(scroller.scrollTop).toBe(100);
});
