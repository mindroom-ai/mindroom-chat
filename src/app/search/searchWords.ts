import { CJK_CHAR_PATTERN } from '../lib/cjkPattern';

export { CJK_CHAR_PATTERN };

// Word rules for message search. They stay out of lib/regex.ts, which is in the initial bundle.

const escapeForRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A letter or digit, as Rust's `char::is_alphanumeric` reads one. `_`, `-` and `.` end a word.
export const WORD_CHAR_PATTERN = '[\\p{Alphabetic}\\p{N}]';

export const SPACED_WORD_CHAR_PATTERN = `(?:(?!${CJK_CHAR_PATTERN})${WORD_CHAR_PATTERN})`;

const CJK_CHAR = new RegExp(CJK_CHAR_PATTERN, 'u');
const SEARCH_TERM = new RegExp(`${CJK_CHAR_PATTERN}+|${SPACED_WORD_CHAR_PATTERN}+`, 'gu');

/** Tuwunel splits terms at punctuation and at transitions between CJK and spaced scripts. */
export const splitSearchTerms = (term: string): string[] => term.match(SEARCH_TERM) ?? [];

/**
 * Matches CJK substrings and whole words in spaced scripts. In a mixed term only the spaced
 * edges need boundaries. Each lookaround reads one Unicode code point, even in long messages.
 */
export const createWholeWordRegex = (words: string[]): RegExp => {
  const alternatives = [...new Set(words)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((word) => {
      const chars = Array.from(word);
      const before = CJK_CHAR.test(chars[0] ?? '') ? '' : `(?<!${SPACED_WORD_CHAR_PATTERN})`;
      const after = CJK_CHAR.test(chars.at(-1) ?? '') ? '' : `(?!${SPACED_WORD_CHAR_PATTERN})`;
      return `${before}${escapeForRegex(word)}${after}`;
    });
  return new RegExp(alternatives.join('|') || '(?!)', 'giu');
};
