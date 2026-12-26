import { createWholeWordRegex } from './searchWords';

/**
 * A case-insensitive pattern for search highlights, such as the words a server search matched,
 * or undefined when none of them has any text. It matches CJK substrings and requires word
 * boundaries at edges written in spaced scripts.
 */
export const makeHighlightRegex = (highlights: string[]): RegExp | undefined => {
  const words = highlights.map((highlight) => highlight.trim()).filter((word) => word !== '');
  return words.length > 0 ? createWholeWordRegex(words) : undefined;
};

/** Where the first match of any of `highlights` starts in `text`, or -1. */
export const findFirstHighlight = (text: string, highlights: string[]): number =>
  makeHighlightRegex(highlights)?.exec(text)?.index ?? -1;
