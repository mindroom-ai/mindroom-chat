import { find as findLinks } from 'linkifyjs';
import { isExplicitWebUrl } from '../../lib/regex';
import { testMatrixTo } from '../../matrix/matrix-to';

// Finding links tokenizes the whole body, which costs far more than rendering a short message.
// A message renders again on every update of its row and mounts again each time it scrolls back
// into a virtualized list, with the same body, so the extracted URLs are kept for recent bodies.
const MAX_CACHED_BODIES = 500;
const cache = new Map<string, string[]>();

const stripCodeSpans = (paragraph: string): string => {
  if (!paragraph.includes('`')) return paragraph;
  // Index the next closer of each length so unmatched openers need no rescans.
  const nextEnd = new Map<number, number>();
  const runs = [...paragraph.matchAll(/`+/g)].reverse().map((run) => {
    let slashStart = run.index;
    while (paragraph[slashStart - 1] === '\\') slashStart -= 1;
    // A backslash can escape the first tick of an opener, but never a closer.
    const escaped = (run.index - slashStart) % 2;
    const length = run[0].length;
    const end = nextEnd.get(length - escaped);
    nextEnd.set(length, run.index + length);
    return { start: run.index + escaped, end };
  });

  let cursor = 0;
  let text = '';
  for (const { start, end } of runs.reverse()) {
    if (start < cursor || end === undefined) continue;
    text += `${paragraph.slice(cursor, start)} `;
    cursor = end;
  }
  return text + paragraph.slice(cursor);
};

const stripMarkdownCode = (body: string): string => {
  if (!body.includes('`') && !body.includes('~')) return body;

  let fence: { depth: number; run: string } | undefined;
  const lines = body.split(/\r\n?|\n/).map((line) => {
    const quote = /^(?: {0,3}> ?)*/.exec(line)?.[0] ?? '';
    const depth = quote.replace(/ /g, '').length;
    const rest = line.slice(quote.length);
    const [, run, tail = ''] = /^ {0,3}(`{3,}|~{3,})(.*)/s.exec(rest) ?? [];
    if (fence && depth < fence.depth) fence = undefined;
    if (fence) {
      if (depth === fence.depth && run?.startsWith(fence.run) && !/[^ \t]/.test(tail)) {
        fence = undefined;
      }
      return '';
    }
    if (run && (run.startsWith('~') || !tail.includes('`'))) {
      fence = { depth, run };
      return '';
    }
    return /^[ \t]*$/.test(rest) ? '' : line;
  });
  // Empty fence lines and blank lines (including quoted ones) separate inline spans.
  const paragraphs = lines.join('\n').split(/(\n\s*\n)/);
  return paragraphs.map(stripCodeSpans).join('');
};

const getRawBodyUrls = (body: string): string[] => {
  const cached = cache.get(body);
  if (cached) return cached;
  const urls = Array.from(
    new Set(
      findLinks(stripMarkdownCode(body), { defaultProtocol: 'https' })
        .filter((link) => link.isLink && link.type === 'url' && isExplicitWebUrl(link.value))
        .map((link) => link.href)
    )
  );
  if (cache.size >= MAX_CACHED_BODIES) cache.delete(cache.keys().next().value as string);
  cache.set(body, urls);
  return urls;
};

const isMatrixLink = (url: string): boolean => {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  return (
    hostname === 'matrix.to' ||
    hostname === 'www.matrix.to' ||
    testMatrixTo(url, { allowExtraParams: true })
  );
};

/** Preview candidates, once each in body order. Like rendered links, `www.` links default to HTTPS. */
export const getBodyUrls = (body: string): string[] => {
  const urls = getRawBodyUrls(body);
  // App permalink recognition depends on the current origin, not just the cached body.
  return urls.length === 0 ? urls : urls.filter((url) => !isMatrixLink(url));
};
