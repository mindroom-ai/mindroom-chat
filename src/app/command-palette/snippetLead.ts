import { startsWithUnspacedScript } from '../lib/fuzzyMatch';

const UNSPACED_LEAD = 8;
// A phone's row shows about 40 characters of a snippet before its ellipsis.
const SPACED_LEAD = 20;

export const safeSnippetOffset = (text: string, at: number): number =>
  Math.max(0, at - Number(/[\uDC00-\uDFFF]/u.test(text.charAt(at))));

export const touchesUnspacedScript = (text: string, at: number): boolean =>
  startsWithUnspacedScript(text.slice(at, at + 2)) ||
  startsWithUnspacedScript(text.slice(safeSnippetOffset(text, at - 1), at));

/** Leave a short lead before a match without cutting a surrogate pair or spaced word. */
export const snippetLeadStart = (text: string, first: number): number => {
  const nearMatch = text.slice(safeSnippetOffset(text, first - UNSPACED_LEAD), first);
  const width = [...nearMatch].some(startsWithUnspacedScript) ? UNSPACED_LEAD : SPACED_LEAD;
  const lead = safeSnippetOffset(text, first - width);
  if (!lead || touchesUnspacedScript(text, lead)) return lead;
  const space = text.indexOf(' ', lead);
  return Math.min(first, space < 0 ? first : space + 1);
};
