import { renderComposerMarkdown } from './composerMarkdown';
import { describe, expect, it } from 'vitest';
import parity from '../../messages/live/__fixtures__/live-markdown-parity-v1.json';
import { renderLive } from './markdownCore';
import { sanitizeCustomHtml } from '../sanitize';
import { cpuNow } from '../../../test/utils/cpuNow';

it('authors and renders portable destination links, not other app schemes', () => {
  const md = '[Spacing](mindroom://ui/settings/appearance?setting=messageSpacing)';
  const href = 'href="mindroom://ui/settings/appearance?setting=messageSpacing"';
  expect(renderComposerMarkdown(md)).toContain(href);
  expect(renderLive(md)).toContain(href);
  expect(renderComposerMarkdown('[Sign in](mindroom://auth/login)')).not.toContain('href=');
});

describe('live reply Markdown', () => {
  it.each(parity.cases.map((testCase) => [testCase.name, testCase] as const))(
    'renders like the runtime: %s',
    (_name, { md, html }) => {
      expect(renderLive(md)).toBe(html);
    }
  );

  it.each([
    ['a processing instruction', '<?php echo 1; ?>', '<p>&lt;?php echo 1; ?&gt;</p>\n'],
    ['a declaration', '<!DOCTYPE html>', '<p>&lt;!DOCTYPE html&gt;</p>\n'],
    [
      'an indented disallowed tag',
      '  <iframe src="x">',
      '<p>&lt;iframe src=&quot;x&quot;&gt;</p>\n',
    ],
  ])('escapes %s that opens a line', (_name, md, html) => {
    expect(renderLive(md)).toBe(html);
  });

  // Not in the parity fixture: the runtime's sanitizer also escapes the comment and the `<` in the value.
  it.each([
    [
      'a comment',
      'Before <!-- <title --> **after**',
      '<p>Before <!-- <title --> <strong>after</strong></p>\n',
    ],
    [
      'a quoted attribute value',
      'See <img src="mxc://example.org/image" alt="<title excerpt"> then **bold**',
      '<p>See <img src="mxc://example.org/image" alt="<title excerpt"> then <strong>bold</strong></p>\n',
    ],
    [
      "a quoted value of an attribute markdown-it's grammar rejects",
      `<p><img 1=2 src="mxc://example.org/image" alt="<title name='&amp;'>"></p>`,
      `<p><img 1=2 src="mxc://example.org/image" alt="<title name='&amp;'>"></p>`,
    ],
  ])('leaves a <title inside %s as it is', (_name, md, html) => {
    expect(renderLive(md)).toBe(html);
  });

  it('keeps HTML openers inside fenced code as code', () => {
    expect(renderLive('```\n<!-- note -->\n<script>\n```')).toBe(
      '<pre><code>&lt;!-- note --&gt;\n&lt;script&gt;\n</code></pre>\n'
    );
  });

  it('separates a complete block HTML line from the Markdown after it', () => {
    expect(renderLive('<div>box</div>\n**after**')).toBe(
      '<div>box</div>\n<p><strong>after</strong></p>\n'
    );
    expect(renderLive('<hr>\n```\ncode\n```')).toBe('<hr>\n<pre><code>code\n</code></pre>\n');
  });

  it('checks the raw line before a fence, but the escaped line between prose lines', () => {
    expect(renderLive('<div>\n<div-extra>box</div>\n**after**')).toBe(
      '<div>\n&lt;div-extra&gt;box&lt;/div&gt;\n**after**'
    );
    expect(renderLive('<div>\r\n<div-extra>box</div>\r\n~~~html\r<!-- note -->')).toBe(
      '<div>\n&lt;div-extra&gt;box&lt;/div&gt;\n<pre><code class="language-html">&lt;!-- note --&gt;</code></pre>\n'
    );
  });

  it('keeps math openers left unclosed in a quote apart from the math block after it', () => {
    expect(renderLive('> $$a\n\n$$b\nc$$')).toBe(
      '<blockquote>\n<p>$$a</p>\n</blockquote>\n<div>$$\nb\nc\n$$</div>\n'
    );
  });

  it('stays fast on a long whitespace run and on many unclosed math openers', () => {
    const start = cpuNow();
    expect(renderLive(`${' '.repeat(64_000)}x\ny`)).toBe(
      `<pre><code>${' '.repeat(63_996)}x\n</code></pre>\n<p>y</p>\n`
    );
    expect(renderLive('$$a\n\n'.repeat(20_000))).toBe('<p>$$a</p>\n'.repeat(20_000));
    expect(cpuNow() - start).toBeLessThan(1000);
  });

  it('reads dollars next to digits and spaces as text, like currency', () => {
    expect(renderLive('Costs 5$ or $ 6 and $7')).toBe('<p>Costs 5$ or $ 6 and $7</p>\n');
    expect(renderLive('$a*b*c$ but *d*')).toBe('<p>$a*b*c$ but <em>d</em></p>\n');
  });

  it('renders Markdown footnotes matching the backend wire format including repeated refs', () => {
    expect(renderLive('Note[^1] and again[^1].\n\n[^1]: Detail.')).toBe(
      [
        '<p>Note<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup> and again<sup class="footnote-ref"><a href="#fn1" id="fnref1:1">[1:1]</a></sup>.</p>',
        '<hr class="footnotes-sep">',
        '<section class="footnotes">',
        '<ol class="footnotes-list">',
        '<li id="fn1" class="footnote-item"><p>Detail. <a href="#fnref1" class="footnote-backref">↩︎</a> <a href="#fnref1:1" class="footnote-backref">↩︎</a></p>',
        '</li>',
        '</ol>',
        '</section>',
        '',
      ].join('\n')
    );
  });

  it('keeps inline footnote syntax ^[a-z] and undefined streaming [^1] refs as literal text', () => {
    expect(renderLive('Regex ^[a-z]+ matches letters.')).toBe(
      '<p>Regex ^[a-z]+ matches letters.</p>\n'
    );
    expect(renderLive('Claim[^1] before definition arrives.')).toBe(
      '<p>Claim[^1] before definition arrives.</p>\n'
    );
  });

  it('numbers named footnotes by first reference and allows section blocks', () => {
    const html = renderLive('First[^alpha], second[^beta].\n\n[^beta]: B.\n[^alpha]: A.');
    expect(html).toContain('<a href="#fn1" id="fnref1">[1]</a>');
    expect(html).toContain('<a href="#fn2" id="fnref2">[2]</a>');
    expect(html).toContain('<li id="fn1" class="footnote-item"><p>A.');
    expect(html).toContain('<li id="fn2" class="footnote-item"><p>B.');
    expect(renderLive('<section>box</section>\n**after**')).toBe(
      '<section>box</section>\n<p><strong>after</strong></p>\n'
    );
  });

  it('falls back to literal text on duplicate footnote definitions without losing URL-only sources', () => {
    const duplicateProse = renderLive(
      'First[^1].\n\n[^1]: First source.\n\nSecond[^1].\n\n[^1]: Second source.'
    );
    expect(duplicateProse).not.toContain('class="footnote-ref"');
    expect(duplicateProse).toContain('[^1]: First source.');
    expect(duplicateProse).toContain('[^1]: Second source.');

    const duplicateUrls = renderLive(
      [
        'Alpha[^1].',
        '',
        '[^1]: https://example.com',
        '',
        'Beta[^1] and [docs].',
        '',
        '[^1]: https://example.org',
        '',
        '[docs]: https://docs.example.com',
      ].join('\n')
    );
    expect(duplicateUrls).not.toContain('class="footnote-ref"');
    expect(duplicateUrls).toContain('<p>[^1]: https://example.com</p>');
    expect(duplicateUrls).toContain('<p>[^1]: https://example.org</p>');
    expect(duplicateUrls).toContain('<a href="https://docs.example.com">docs</a>');
  });

  it('counts nested definitions, falling back only when their labels repeat', () => {
    expect(renderLive('Note[^a] and [^b].\n\n[^a]: Outer.\n\n    [^b]: Inner.')).toContain(
      '<li id="fn2" class="footnote-item"><p>Inner.'
    );
    expect(renderLive('[^a]: Outer.\n\n    [^a]: Inner.')).toBe(
      '<p>[^a]: Outer.</p>\n<pre><code>[^a]: Inner.\n</code></pre>\n'
    );
  });

  it('does not false-flag a paragraph-interrupting or code-fenced single footnote definition', () => {
    const interrupting = renderLive('Note[^1]\n[^1]: Detail.');
    expect(interrupting).toContain(
      '<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>'
    );
    expect(interrupting).toContain(
      '<li id="fn1" class="footnote-item"><p>Detail. <a href="#fnref1" class="footnote-backref">↩︎</a></p>'
    );

    const withCodeBlock = renderLive(
      'Note[^1].\n\n```\n[^1]: Not a definition.\n```\n\n[^1]: Real detail.'
    );
    expect(withCodeBlock).toContain(
      '<sup class="footnote-ref"><a href="#fn1" id="fnref1">[1]</a></sup>'
    );
    expect(withCodeBlock).toContain('<li id="fn1" class="footnote-item"><p>Real detail.');
    expect(withCodeBlock).toContain('<code>[^1]: Not a definition.\n</code>');
  });

  it('keeps HTML comments and blocks unescaped for CommonMark parsing only when commonMarkHtml is true', () => {
    expect(renderLive('<!-- note -->\n**after**')).toBe(
      '<p>&lt;!-- note --&gt;<br>\n<strong>after</strong></p>\n'
    );
    expect(renderLive('<!-- note -->\n**after**', true)).toBe(
      '<!-- note -->\n<p><strong>after</strong></p>\n'
    );
    expect(renderLive('<!-- <script>alert(1)</script> -->\n**after**', true)).toBe(
      '<!-- <script>alert(1)</script> -->\n<p><strong>after</strong></p>\n'
    );
    expect(renderLive('<!-- note --><script>alert(1)</script>', true)).toBe(
      '<!-- note -->&lt;script&gt;alert(1)&lt;/script&gt;'
    );
    expect(renderLive('<script>alert(1)</script>\n\n**after**', true)).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;\n<p><strong>after</strong></p>\n'
    );

    const doctype = renderLive('<!DOCTYPE html>\n**after**', true);
    expect(doctype).toBe('<!DOCTYPE html>\n<p><strong>after</strong></p>\n');
    expect(sanitizeCustomHtml(doctype).trim()).toBe('<p><strong>after</strong></p>');

    const processingInstruction = renderLive('<?php echo 1; ?>\n**after**', true);
    expect(processingInstruction).toBe('<?php echo 1; ?>\n<p><strong>after</strong></p>\n');
    expect(sanitizeCustomHtml(processingInstruction).trim()).toBe('<p><strong>after</strong></p>');
  });

  it('parses multiline HTML comments across disallowed tags, fenced code, and list items', () => {
    const pictureComment = renderLive('<!-- <picture>\n</picture> -->\n\n## Setup', true);
    expect(pictureComment).toBe('<!-- <picture>\n</picture> -->\n<h2>Setup</h2>\n');
    expect(sanitizeCustomHtml(pictureComment).trim()).toBe('<h2>Setup</h2>');

    const scriptComment = renderLive('<!-- note\n<script>x</script>\n-->\n\n## After', true);
    expect(scriptComment).toBe('<!-- note\n<script>x</script>\n-->\n<h2>After</h2>\n');
    expect(sanitizeCustomHtml(scriptComment).trim()).toBe('<h2>After</h2>');

    const fencedInComment = renderLive(
      ['<!-- <figure>', '```sh', 'npm test', '```', '</figure> -->', '', '## Install'].join('\n'),
      true
    );
    expect(fencedInComment).toBe(
      '<!-- <figure>\n```sh\nnpm test\n```\n</figure> -->\n<h2>Install</h2>\n'
    );
    const sanitizedFencedInComment = sanitizeCustomHtml(fencedInComment).trim();
    expect(sanitizedFencedInComment).toBe('<h2>Install</h2>');
    expect(sanitizedFencedInComment).not.toContain('<!--');

    const listComment = renderLive(
      ['- <!-- <picture>', '  </picture> -->', '', '## Setup'].join('\n'),
      true
    );
    expect(listComment).toBe(
      '<ul>\n<li>\n<!-- <picture>\n</picture> -->\n</li>\n</ul>\n<h2>Setup</h2>\n'
    );
    const sanitizedListComment = sanitizeCustomHtml(listComment);
    expect(sanitizedListComment).toContain('<h2>Setup</h2>');
    expect(sanitizedListComment).not.toContain('<!--');
    expect(sanitizedListComment).not.toContain('picture');

    const afterPictureComment = renderLive(
      '<!-- <picture>\n</picture> -->\n<picture>after</picture>',
      true
    );
    expect(afterPictureComment).toBe(
      '<!-- <picture>\n</picture> -->\n<p><picture>after</picture></p>\n'
    );
    expect(sanitizeCustomHtml(afterPictureComment).trim()).toBe('<p>after</p>');

    expect(renderLive('<!-->\n**after**', true)).toBe('<!-->\n<p><strong>after</strong></p>\n');
    expect(renderLive('<!--->\n**after**', true)).toBe('<!--->\n<p><strong>after</strong></p>\n');
  });

  it.each([
    ['fenced code', '```\n<!-- slot -->\n```', '<pre><code>&lt;!-- slot --&gt;\n</code></pre>\n'],
    [
      'list-indented fences',
      '- Example:\n    ~~~html\n    <!-- slot -->\n    ~~~',
      '<ul>\n<li>Example:<pre><code class="language-html">&lt;!-- slot --&gt;\n</code></pre>\n</li>\n</ul>\n',
    ],
    [
      'list-marker fences',
      '- ```html\n  <!-- slot -->\n  ```',
      '<ul>\n<li>\n<pre><code class="language-html">&lt;!-- slot --&gt;\n</code></pre>\n</li>\n</ul>\n',
    ],
    [
      'blockquote indented code',
      '>     <!-- slot -->',
      '<blockquote>\n<pre><code>&lt;!-- slot --&gt;\n</code></pre>\n</blockquote>\n',
    ],
    [
      'inline code spans',
      'Use `<!-- slot -->` here',
      '<p>Use <code>&lt;!-- slot --&gt;</code> here</p>\n',
    ],
  ])('preserves comments inside %s when commonMarkHtml is true', (_name, md, html) => {
    expect(renderLive(md, true)).toBe(html);
  });
});
