import { isTag, isText, type ChildNode } from 'domhandler';
import { find as findLinks } from 'linkifyjs';
import { parseHttpUrl } from '../lib/httpUrl';
import { isExplicitWebUrl } from '../lib/regex';
import { containsSpoiler } from './linkFaviconPolicy';
import { parseHtmlToDom } from './parseHtml';

const SKIP_TAGS = new Set([
  'code',
  'pre',
  'mx-reply',
  'style',
  'script',
  'textarea',
  'option',
  'noscript',
  'iframe',
  'template',
]);
const BLOCK_TAGS = new Set([
  'br',
  'p',
  'div',
  'li',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'td',
  'th',
  'hr',
  'section',
  'details',
  'summary',
  'ul',
  'ol',
  'table',
]);

const isCredentialFreeWebUrl = (url: string): boolean => {
  const parsed = parseHttpUrl(url);
  return Boolean(parsed && !parsed.username && !parsed.password);
};

const addTextUrls = (text: string, urls: Set<string>, relations: boolean): void => {
  if (relations) {
    for (const match of text.matchAll(/(?:^|[\s(<])((?:matrix:)(?:roomid|r)\/[^\s<>)[\]]+)/g)) {
      const uri = match[1];
      if (!uri) continue;
      let end = uri.length;
      while (end > 0 && '.,;:!?'.includes(uri.charAt(end - 1))) end -= 1;
      urls.add(uri.slice(0, end));
    }
  }
  for (const link of findLinks(text, { defaultProtocol: 'https' })) {
    if (
      link.isLink &&
      link.type === 'url' &&
      isExplicitWebUrl(link.value) &&
      isCredentialFreeWebUrl(link.href)
    ) {
      urls.add(link.href);
    }
  }
};

const addHtmlUrls = (html: string, urls: Set<string>, relations: boolean): void => {
  let nodes: ReturnType<typeof parseHtmlToDom>;
  try {
    nodes = parseHtmlToDom(html);
  } catch {
    // Do not scan the plain fallback, which can contain hidden destinations.
    return;
  }

  let text = '';
  const flushText = () => {
    if (text.trim()) addTextUrls(text, urls, relations);
    text = '';
  };
  const addAttributeUrl = (value: string | undefined) => {
    const url = value?.trim();
    if (relations && url?.startsWith('matrix:')) urls.add(url);
    if (url && /^https?:\/\//i.test(url) && isCredentialFreeWebUrl(url)) urls.add(url);
  };
  function walk(nodes: readonly ChildNode[]) {
    for (const node of nodes) {
      if (isText(node)) text += node.data;
      if (!isTag(node)) continue;
      const { name, attribs, children } = node;
      if (
        SKIP_TAGS.has(name) ||
        'data-mx-spoiler' in attribs ||
        ((name === 'span' || name === 'div') && 'data-mx-maths' in attribs)
      ) {
        text += ' ';
        continue;
      }
      if (name === 'details' && !('open' in attribs)) {
        const summary = children.find((child) => isTag(child) && child.name === 'summary');
        text += ' ';
        if (summary) walk([summary]);
        text += ' ';
        continue;
      }
      const href = name === 'a' ? attribs.href : undefined;
      if (href) {
        // A link label is not a destination, even if it looks like a different URL.
        flushText();
        if (!containsSpoiler(children)) addAttributeUrl(href);
        continue;
      }
      if (name === 'img') {
        flushText();
        // Sanitization drops external inline images; they can still have a preview card.
        if (!relations) addAttributeUrl(attribs.src);
        continue;
      }
      const block = BLOCK_TAGS.has(name);
      if (block) text += ' ';
      walk(children);
      if (block) text += ' ';
    }
  }
  walk(nodes);
  flushText();
};

/** RenderBody uses the plain body when this HTML alternative is absent or empty. */
export const getFormattedMessageBody = (content: Record<string, unknown>): string | undefined =>
  content.format === 'org.matrix.custom.html' &&
  typeof content.formatted_body === 'string' &&
  content.formatted_body.length > 0
    ? content.formatted_body
    : undefined;

/** Uncached so a session projection does not retain private bodies in the preview cache. */
export const extractVisibleBodyUrls = (
  body: string,
  html?: string,
  relations = false
): string[] => {
  const urls = new Set<string>();
  if (html) addHtmlUrls(html, urls, relations);
  else addTextUrls(body, urls, relations);
  return [...urls];
};
