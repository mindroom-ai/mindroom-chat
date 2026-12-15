import { type ChildNode, isTag, isText } from 'domhandler';
import { renderComposerMarkdown } from '../rich-text/markdown/composerMarkdown';
import { parseHtmlToDom } from '../rich-text/parseHtml';

const inlineMarks = new Set(['i', 's', 'strong', 'u']);

type HtmlRun = string | { tag: string; children: ChildNode[] };

// Splitting a Slate leaf can close and reopen the same mark around otherwise unchanged text.
// Coalesce only adjacent identical marks; keep their attributes and all other tags in the shape.
const htmlShape = (nodes: ChildNode[]): unknown[] => {
  const runs: HtmlRun[] = [];
  for (const node of nodes) {
    const previous = runs.at(-1);
    if (isText(node)) {
      if (typeof previous === 'string') runs[runs.length - 1] = previous + node.data;
      else runs.push(node.data);
    } else if (isTag(node)) {
      const tag = JSON.stringify([node.name, node.attribs]);
      const isMark =
        inlineMarks.has(node.name) ||
        (node.name === 'span' &&
          Object.keys(node.attribs).length === 1 &&
          node.attribs['data-mx-spoiler'] === '');
      if (isMark && typeof previous === 'object' && previous.tag === tag)
        previous.children.push(...node.children);
      else runs.push({ tag, children: [...node.children] });
    }
  }
  return runs.map((run) => (typeof run === 'string' ? run : [run.tag, htmlShape(run.children)]));
};

/** True only if the real send output adds one non-nested link to the requested destination. */
export const addsOnlyMarkdownLink = (
  before: string,
  after: string,
  destination: string,
  linkSchemes?: readonly string[]
): boolean => {
  if (before === after) return false;
  const renderedLink = renderComposerMarkdown(`[link](${destination})`, linkSchemes, true);
  const opening = /^<a\b[^>]*>/.exec(renderedLink)?.[0];
  if (!opening) return false;
  let beforeShape: string | undefined;
  for (const match of after.matchAll(/(<a\b[^>]*>)([\s\S]*?)<\/a>/g)) {
    const [link, tag, label] = match;
    if (tag !== opening || label === undefined || /<a\b/.test(label)) continue;
    const unwrapped = after.slice(0, match.index) + label + after.slice(match.index + link.length);
    if (before === unwrapped) return true;
    beforeShape ??= JSON.stringify(htmlShape(parseHtmlToDom(before)));
    if (beforeShape === JSON.stringify(htmlShape(parseHtmlToDom(unwrapped)))) return true;
  }
  return false;
};
