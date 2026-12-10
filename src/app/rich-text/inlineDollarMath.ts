const DOLLAR_WHITESPACE = /\s/;
const ASCII_ALPHANUMERIC = /[A-Za-z0-9]/;
const CURRENCY_AMOUNT = /(?:\.[0-9]{2,}|(?:[0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]+)(?:[.,][0-9]+)?)/;
const CURRENCY_AMOUNT_START = new RegExp(`^${CURRENCY_AMOUNT.source}`);
const RATE_SUFFIX = /\/[A-Za-z]{2}[A-Za-z0-9-]*/;
const RATE_SUFFIX_START = new RegExp(`^${RATE_SUFFIX.source}`);
const RATE_SUFFIX_FULL = new RegExp(`^${RATE_SUFFIX.source}$`);
const CURRENCY_RANGE_START = new RegExp(String.raw`^[-–]\s*\\?\$?${CURRENCY_AMOUNT.source}`);
const CURRENCY_WORD_START =
  /^(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|BRL|MXN|bucks?|cents?|dollars?)\b/i;
const REGIONAL_DOLLAR_PREFIX_REG =
  /(?:^|[^A-Za-z\\{])(?:US|CA|AU|NZ|HK|SG|MX|NT|TW|USD|CAD|AUD|NZD|HKD|SGD|MXN)$/;
const TRAILING_OPENER_BEFORE_DOLLAR =
  /[\s([{\u2014\u2013](?:\*{1,3}|_{1,3}|~{1,2}|["'\u201c\u2018])$/;

const isBackslashEscaped = (source: string, pos: number): boolean => {
  let start = pos;
  while (start > 0 && source[start - 1] === '\\') start -= 1;
  return (pos - start) % 2 === 1;
};

const completedFormattedPrice = (source: string, start: number, afterAmount: string): boolean => {
  const rest = afterAmount.replace(RATE_SUFFIX_START, '');
  const marker = rest.charAt(0);
  if (!marker || !'*_~'.includes(marker)) return false;
  let closeSize = 1;
  while (closeSize < 4 && rest.charAt(closeSize) === marker) closeSize += 1;
  if ((marker === '~' && closeSize !== 2) || closeSize < 2 || closeSize > 3) return false;
  const after = rest.charAt(closeSize);
  if (after && !DOLLAR_WHITESPACE.test(after) && !'.,;:!?\u2014\u2013-)]}/'.includes(after))
    return false;
  let rawStart = start;
  while (rawStart > Math.max(0, start - 4) && source[rawStart - 1] === marker) rawStart -= 1;
  const openSize = start - rawStart - Number(isBackslashEscaped(source, rawStart));
  return marker === '~' ? openSize === 2 : closeSize <= openSize && openSize <= 3;
};

const isCurrencyLikeInlineMath = (content: string, source: string, start: number): boolean => {
  const amount = CURRENCY_AMOUNT_START.exec(content);
  if (!amount) return false;
  const afterAmount = content.slice(amount[0].length);
  const trimmed = afterAmount.trim();
  if (
    trimmed === '' ||
    CURRENCY_WORD_START.test(trimmed) ||
    RATE_SUFFIX_FULL.test(trimmed) ||
    CURRENCY_RANGE_START.test(trimmed)
  )
    return true;
  const last = content.charAt(content.length - 1);
  return (
    completedFormattedPrice(source, start, afterAmount) ||
    ('/({'.includes(last) && !isBackslashEscaped(content, content.length - 1)) ||
    (last === '[' &&
      content.length >= 2 &&
      DOLLAR_WHITESPACE.test(content.charAt(content.length - 2))) ||
    REGIONAL_DOLLAR_PREFIX_REG.test(content) ||
    TRAILING_OPENER_BEFORE_DOLLAR.test(content)
  );
};

/** Shared with the MindRoom backend. `end` and `limit` are exclusive. */
export const matchInlineDollar = (
  source: string,
  start: number,
  limit?: number,
  options?: { allowPrecedingDollar?: boolean }
): { end: number; content: string } | null => {
  const endLimit = Math.min(limit ?? source.length, source.length);
  if (
    !(start >= 0 && start < endLimit - 1) ||
    source[start] !== '$' ||
    isBackslashEscaped(source, start)
  )
    return null;
  const before = source.charAt(start - 1);
  if (
    (!options?.allowPrecedingDollar && before === '$' && !isBackslashEscaped(source, start - 1)) ||
    ASCII_ALPHANUMERIC.test(before)
  )
    return null;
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
  if (pos === endLimit || DOLLAR_WHITESPACE.test(source.charAt(pos - 1))) return null;
  const end = pos + 1;
  const after = end < endLimit ? source.charAt(end) : '';
  if (after === '$' || ASCII_ALPHANUMERIC.test(after)) return null;
  const content = source.slice(start + 1, pos);
  return isCurrencyLikeInlineMath(content, source, start) ? null : { end, content };
};
