const DOLLAR_WHITESPACE = /\s/;
const ASCII_LETTER = /[A-Za-z]/;
const CURRENCY_AMOUNT = /(?:\.[0-9]{2,}|(?:[0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]+)(?:[.,][0-9]+)?)/;
const CURRENCY_AMOUNT_START = new RegExp(`^${CURRENCY_AMOUNT.source}`);
const RATE_SUFFIX = /\/[A-Za-z]{2}[A-Za-z0-9-]*/;
const RATE_SUFFIX_START = new RegExp(`^${RATE_SUFFIX.source}`);
const CURRENCY_WORD = /(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|BRL|MXN|bucks?|cents?|dollars?)/;
const CURRENCY_UNIT = new RegExp(`^(?:${CURRENCY_WORD.source}|${RATE_SUFFIX.source})$`, 'i');
const CURRENCY_RANGE_START = new RegExp(String.raw`^[-–]\s*\\?\$?${CURRENCY_AMOUNT.source}`);
const CURRENCY_RANGE = new RegExp(`${CURRENCY_RANGE_START.source}(?:${RATE_SUFFIX.source})?$`);
const FORMATTED_CURRENCY_WORD = new RegExp(String.raw`^\s+${CURRENCY_WORD.source}\b`, 'i');

const isDollarBoundaryWordChar = (char: string): boolean => /[A-Za-z0-9]|\p{Nd}/u.test(char);

const isBackslashEscaped = (source: string, pos: number): boolean => {
  let start = pos;
  while (start > 0 && source[start - 1] === '\\') start -= 1;
  return (pos - start) % 2 === 1;
};

const completedFormattedPrice = (source: string, start: number, afterAmount: string): boolean => {
  const rest = afterAmount
    .replace(CURRENCY_RANGE_START, '')
    .replace(RATE_SUFFIX_START, '')
    .replace(FORMATTED_CURRENCY_WORD, '');
  const marker = rest.charAt(0);
  if (!marker || !'*_~'.includes(marker)) return false;
  let closeSize = 1;
  while (closeSize < 4 && rest.charAt(closeSize) === marker) closeSize += 1;
  if ((marker === '~' && closeSize !== 2) || closeSize > 3) return false;
  const after = rest.charAt(closeSize);
  if (after && !DOLLAR_WHITESPACE.test(after) && !'.,;:!?\u2014\u2013-)]}/'.includes(after))
    return false;
  let rawStart = start;
  while (rawStart > Math.max(0, start - 4) && source[rawStart - 1] === marker) rawStart -= 1;
  const openSize = start - rawStart - Number(isBackslashEscaped(source, rawStart));
  return marker === '~' ? openSize === 2 : closeSize <= openSize && openSize <= 3;
};

const hasLooseProseWords = (text: string): boolean => {
  let depth = 0;
  let pos = 0;
  let twoLetterWords = 0;
  while (pos < text.length) {
    const char = text.charAt(pos);
    if (char === '\\') {
      pos += 1;
      if (!ASCII_LETTER.test(text.charAt(pos))) pos += 1;
      else while (ASCII_LETTER.test(text.charAt(pos))) pos += 1;
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && DOLLAR_WHITESPACE.test(char)) {
      while (DOLLAR_WHITESPACE.test(text.charAt(pos))) pos += 1;
      const start = pos;
      while (ASCII_LETTER.test(text.charAt(pos))) pos += 1;
      const size = pos - start;
      if (pos === text.length || !'(_^'.includes(text.charAt(pos))) {
        if (size === 2) twoLetterWords += 1;
        if (size >= 3 || twoLetterWords >= 2) return true;
      }
      continue;
    }
    pos += 1;
  }
  return false;
};

const isCurrencyLikeInlineMath = (content: string, source: string, start: number): boolean => {
  const amount = CURRENCY_AMOUNT_START.exec(content);
  if (!amount) return false;
  const afterAmount = content.slice(amount[0].length);
  const trimmed = afterAmount.trim();
  if (trimmed === '' || CURRENCY_UNIT.test(trimmed) || CURRENCY_RANGE.test(trimmed)) return true;
  return (
    completedFormattedPrice(source, start, afterAmount) ||
    ('/([{'.includes(content.charAt(content.length - 1)) &&
      !isBackslashEscaped(content, content.length - 1)) ||
    hasLooseProseWords(afterAmount)
  );
};

/** Shared with the MindRoom backend. `end` and `limit` are exclusive. */
export const matchInlineDollar = (
  source: string,
  start: number,
  limit?: number
): { end: number; content: string } | null => {
  const endLimit = Math.min(limit ?? source.length, source.length);
  if (
    !(start >= 0 && start < endLimit - 1) ||
    source[start] !== '$' ||
    isBackslashEscaped(source, start)
  )
    return null;
  // A decimal digit may span two UTF-16 code units.
  const before = Array.from(source.slice(Math.max(0, start - 2), start)).at(-1) ?? '';
  if (before === '$' || isDollarBoundaryWordChar(before)) return null;
  const next = source.charAt(start + 1);
  if (next === '$' || DOLLAR_WHITESPACE.test(next)) return null;

  let pos = start + 1;
  while (pos < endLimit) {
    const char = source.charAt(pos);
    if ('\n\r`'.includes(char)) return null;
    if (char === '$') break; // Never scan past the first unescaped dollar.
    if (char === '\\' && pos + 1 < endLimit && !'\n\r'.includes(source.charAt(pos + 1))) pos += 2;
    else pos += 1;
  }
  const end = pos + 1;
  const [after = ''] = source.slice(end, Math.min(end + 2, endLimit));
  if (
    pos === endLimit ||
    DOLLAR_WHITESPACE.test(source.charAt(pos - 1)) ||
    after === '$' ||
    isDollarBoundaryWordChar(after)
  )
    return null;
  const content = source.slice(start + 1, pos);
  return isCurrencyLikeInlineMath(content, source, start) ? null : { end, content };
};
