// Word rules for message search. They stay out of lib/regex.ts, which loads with the app's first
// render, so only search downloads them.

const escapeForRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A letter or digit, as Rust's `char::is_alphanumeric` reads one. `_`, `-` and `.` end a word.
export const WORD_CHAR_PATTERN = '[\\p{Alphabetic}\\p{N}]';

// Keep these ranges in sync with mindroom-tuwunel's src/service/rooms/search/cjk.rs.
const CJK_CHAR_PATTERN =
  '[\\u{3005}-\\u{3007}\\u{3021}-\\u{3029}\\u{3031}-\\u{3035}\\u{3038}-\\u{303C}' +
  '\\u{3041}-\\u{3096}\\u{309D}-\\u{309F}\\u{30A1}-\\u{30FA}\\u{30FC}-\\u{30FF}' +
  '\\u{31F0}-\\u{31FF}\\u{3400}-\\u{4DBF}\\u{4E00}-\\u{9FFF}\\u{F900}-\\u{FAFF}' +
  '\\u{FF66}-\\u{FF9F}\\u{1AFF0}-\\u{1B16F}\\u{20000}-\\u{3FFFF}]';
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
