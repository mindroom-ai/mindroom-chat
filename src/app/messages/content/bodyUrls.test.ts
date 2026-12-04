import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_APP_WEB_ORIGIN } from '../../native/nativeAppOrigin';

const find = vi.hoisted(() => vi.fn());
vi.mock('linkifyjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('linkifyjs')>();
  find.mockImplementation(actual.find);
  return { ...actual, find };
});

const { getBodyUrls } = await import('./bodyUrls');

afterEach(() => {
  find.mockClear();
  vi.unstubAllGlobals();
});

describe('getBodyUrls', () => {
  it('lists each http(s) URL once, in order, and skips other links', () => {
    expect(
      getBodyUrls(
        'See https://a.example/x and http://b.example, mailto:me@example.org, then https://a.example/x again'
      )
    ).toEqual(['https://a.example/x', 'http://b.example']);
  });

  it('skips bare domains but defaults www links to HTTPS', () => {
    expect(getBodyUrls('http://b.example then example.org')).toEqual(['http://b.example']);
    expect(getBodyUrls('www.example.org')).toEqual(['https://www.example.org']);
  });

  it('skips Matrix identifier server names while keeping explicit links', () => {
    expect(getBodyUrls('@alice:example.org #lobby:example.net !room:example.com')).toEqual([]);
    expect(getBodyUrls('ping @a:example.org and https://example.org/page')).toEqual([
      'https://example.org/page',
    ]);
  });

  it('does not mistake filenames for links', () => {
    expect(getBodyUrls('see README.md and main.rs, run deploy.sh, edit config.py')).toEqual([]);
  });

  it('applies the same rule in CJK prose without guessing at mentions', () => {
    expect(getBodyUrls('@alice，先看「example.org」，10:30聊。')).toEqual([]);
    expect(getBodyUrls('@alice，先看 https://example.org ，10:30聊。')).toEqual([
      'https://example.org',
    ]);
  });

  it.each([
    ['single and double backticks', '`https://hidden.example/` `` `https://other.example/` ``'],
    ['even opening escapes', '\\\\`https://hidden.example/`'],
    ['escaped-looking closer', '`https://hidden.example/ \\`'],
    ['a code-wrapped Markdown link', '`[docs](https://hidden.example/)`'],
    ['an adjacent word', 'word`https://hidden.example/`'],
  ])('skips inline code with %s without joining adjacent text', (_name, code) => {
    expect(getBodyUrls(`${code}https://visible.example/`)).toEqual(['https://visible.example/']);
  });

  it.each([
    ['an escaped opener', '\\`https://visible.example/ `'],
    ['an unmatched opener', '` https://visible.example/'],
    ['a mismatched closer', '`` https://visible.example/ `'],
    ['separate paragraphs', '`\n \t\nhttps://visible.example/\n\n`'],
    ['separate quoted paragraphs', '> `\n> \n> https://visible.example/\n>\n> `'],
    ['a backticked link label', '[`https://label.example/`](https://visible.example/)'],
  ])('keeps the visible URL given %s', (_name, body) => {
    expect(getBodyUrls(body)).toEqual(['https://visible.example/']);
  });

  it.each([
    ['backticks and a language', '   ```js\nhttps://hidden.example/\n   ````\t'],
    ['tildes and CRLF', '~~~ text `info`\r\nhttps://hidden.example/\r\n~~~'],
    ['a shorter nested fence', '````\n```\nhttps://hidden.example/\n```\n````'],
    [
      'closing lines with text or the wrong marker',
      '```\n``` not a closer\n~~~\nhttps://hidden.example/\n```',
    ],
    ['a single-line triple-backtick span', '```https://hidden.example/```'],
    ['a blockquote', '> ```\n> > ```\n> https://hidden.example/\n> ```'],
    ['a fence between stray backticks', '`\n```\nhttps://hidden.example/\n```'],
  ])('skips URLs in %s and resumes scanning after it', (_name, code) => {
    expect(getBodyUrls(`${code}\nhttps://visible.example/ \``)).toEqual([
      'https://visible.example/',
    ]);
  });

  it('skips an unclosed fence until the end of its blockquote or the body', () => {
    expect(getBodyUrls('> > ```\n> > https://hidden.example/\n> https://visible.example/')).toEqual(
      ['https://visible.example/']
    );
    expect(getBodyUrls('https://visible.example/\n```\n\nhttps://hidden.example/')).toEqual([
      'https://visible.example/',
    ]);
  });

  it.each([
    'https://matrix.to/#/!room:example.org/$event1?via=example.org',
    'https://matrix.to/#/@alice:example.org',
    'http://matrix.to/#/!room:example.org',
    'www.matrix.to/#/!room:example.org',
    'https://matrix.to/',
    `${NATIVE_APP_WEB_ORIGIN}/!room:example.org`,
    `${NATIVE_APP_WEB_ORIGIN}/!room:example.org/$event1?threadId=$root`,
  ])('skips the preview for %s', (url) => {
    expect(getBodyUrls(url)).toEqual([]);
  });

  it('keeps other URLs in body order when a Matrix permalink is mixed in', () => {
    expect(
      getBodyUrls(
        'https://matrix.org/docs/ https://matrix.to/#/!room:example.org https://example.org/article'
      )
    ).toEqual(['https://matrix.org/docs/', 'https://example.org/article']);
  });

  it('tokenizes a body once but filters app permalinks against the current origin each time', () => {
    const body = 'https://chat.example.org/!room:example.org/$event1?focusEvent=1';
    vi.stubGlobal('window', { location: { origin: 'https://chat.example.org' } });
    expect(getBodyUrls(body)).toEqual([]);

    vi.stubGlobal('window', { location: { origin: 'https://chat.example.net' } });
    expect(getBodyUrls(body)).toEqual([body]);
    expect(find).toHaveBeenCalledTimes(1);
  });
});
