const ASCII_WHITESPACE = /[ \t\n\r\f\v]/;
const ASCII_ALPHANUMERIC = /[A-Za-z0-9]/;
const ASCII_LETTER = /[A-Za-z]/;
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
const DOLLAR_REGION_PREFIXES_1 = new Set(['C', 'A', 'S', 'R']);
const DOLLAR_REGION_PREFIXES_2 = new Set([
  'US',
  'CA',
  'AU',
  'NZ',
  'HK',
  'SG',
  'NT',
  'TW',
  'MX',
  'RD',
  'BR',
  'AR',
  'CL',
  'CO',
  'TT',
  'JM',
  'BZ',
  'NA',
  'ZW',
]);
const DOLLAR_REGION_PREFIXES_3 = new Set(['USD', 'CAD', 'AUD', 'NZD', 'HKD', 'SGD', 'TWD', 'MXN']);
const REGIONAL_SYMBOL_FOLLOW_PUNCTUATION = '.,;:!?\u2014\u2013-';
const FORMATTED_PRICE_FOLLOW_PUNCTUATION = `${REGIONAL_SYMBOL_FOLLOW_PUNCTUATION})]}/`;
const CURRENCY_AMOUNT = /(?:\.\d+|(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d+)?)/;
const CURRENCY_AMOUNT_START = new RegExp(`^${CURRENCY_AMOUNT.source}`);
const RATE_SUFFIX_START = /^\/[A-Za-z][A-Za-z0-9-]*/;
const CURRENCY_UNIT =
  /^(?:(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|BRL|MXN)\b|(?:bucks?|cents?|dollars?)\b|\/[A-Za-z][A-Za-z0-9-]*$)/i;
const DOLLAR_WHITESPACE = /\s/;
const CURRENCY_RANGE_START = new RegExp(String.raw`^[-–]\s*\\?\$?${CURRENCY_AMOUNT.source}`);
const CURRENCY_RANGE = new RegExp(
  String.raw`${CURRENCY_RANGE_START.source}(?:/(?:hr|hour|day|wk|week|mo|month|yr|year))?$`,
  'i'
);

const isDollarBoundaryWordChar = (char: string): boolean =>
  ASCII_ALPHANUMERIC.test(char) || /\p{Nd}/u.test(char);

const isEscaped = (source: string, pos: number): boolean => {
  let start = pos;
  while (start > 0 && source[start - 1] === '\\') start -= 1;
  return (pos - start) % 2 === 1;
};

// Trim in linear time, even if a long whitespace run falls in the middle.
const trimAsciiWhitespace = (text: string): string => {
  let start = 0;
  while (ASCII_WHITESPACE.test(text.charAt(start))) start += 1;
  let end = text.length;
  while (end > start && ASCII_WHITESPACE.test(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
};

// Read a whole emphasis run, never a valid prefix of a longer run.
const markerEnd = (text: string, pos: number): number => {
  const char = text.charAt(pos);
  if (!char || !'*_~'.includes(char)) return pos;
  let end = pos + 1;
  while (text.charAt(end) === char) end += 1;
  const size = end - pos;
  const valid = char === '~' ? size === 2 : size <= 3;
  return valid ? end : pos;
};

const completedFormattedPrice = (source: string, start: number, rest: string): boolean => {
  const size = markerEnd(rest, 0);
  const afterMarker = rest.charAt(size);
  if (
    !size ||
    (!ASCII_WHITESPACE.test(afterMarker) &&
      !FORMATTED_PRICE_FOLLOW_PUNCTUATION.includes(afterMarker))
  )
    return false;
  const marker = rest.charAt(0);
  let pos = start - 1;
  while (pos >= 0) {
    const char = source.charAt(pos);
    if ('\n\r$'.includes(char) || (char === '`' && !isEscaped(source, pos))) return false;
    if (char !== marker) {
      pos -= 1;
      continue;
    }
    const runEnd = pos + 1;
    let rawStart = pos;
    while (rawStart > 0 && source.charAt(rawStart - 1) === marker) rawStart -= 1;
    const runStart = isEscaped(source, rawStart) ? rawStart + 1 : rawStart;
    if (runEnd - runStart === size) {
      // The nearest matching run must open emphasis, not close it.
      const nextChar = source.charAt(runEnd);
      if (DOLLAR_WHITESPACE.test(nextChar)) return false;
      const prevIsWord = ASCII_ALPHANUMERIC.test(source.charAt(runStart - 1));
      if (marker === '_' && prevIsWord) return false;
      return !prevIsWord || !ASCII_PUNCTUATION.test(nextChar);
    }
    pos = rawStart - 1;
  }
  return false;
};

const dollarRegionPrefixStart = (content: string): number => {
  let idx = content.length;
  while (idx > 0 && content.length - idx < 3 && /[A-Z]/.test(content.charAt(idx - 1))) idx -= 1;
  // Do not peel an otherwise valid code from the end of a longer word.
  if (idx > 0 && ASCII_LETTER.test(content.charAt(idx - 1))) return content.length;
  const region = content.slice(idx);
  if (
    DOLLAR_REGION_PREFIXES_1.has(region) ||
    DOLLAR_REGION_PREFIXES_2.has(region) ||
    DOLLAR_REGION_PREFIXES_3.has(region)
  )
    return idx;
  return content.length;
};

const closingDollarIsCurrencySymbol = (
  content: string,
  source: string,
  end: number,
  limit: number
): boolean => {
  let idx = content.length;
  if (content.charAt(idx - 1) === '/' && !isEscaped(content, idx - 1)) return true;

  idx = dollarRegionPrefixStart(content);
  const regionLength = content.length - idx;
  let marker = '';
  const char = content.charAt(idx - 1);
  if (char && '*_~'.includes(char)) {
    let rawStart = idx - 1;
    while (rawStart > 0 && content.charAt(rawStart - 1) === char) rawStart -= 1;
    const markerStart = isEscaped(content, rawStart) ? rawStart + 1 : rawStart;
    const size = idx - markerStart;
    const valid = char === '~' ? size === 2 : size >= 1 && size <= 3;
    if (valid && content.charAt(markerStart - 1) !== char) {
      marker = content.slice(markerStart, idx);
      idx = markerStart;
    }
  }

  if (!idx) return false;
  const before = content.charAt(idx - 1);
  const bracket = isEscaped(content, idx - 1) ? -1 : '([{'.indexOf(before);
  const beforeIsSep = ASCII_WHITESPACE.test(before) || '\u2014\u2013,:;-'.includes(before);
  if (end + 1 < limit && source.charAt(end) === '/' && ASCII_LETTER.test(source.charAt(end + 1))) {
    return bracket >= 0 || (beforeIsSep && (marker !== '' || regionLength >= 2));
  }

  const suffixPos = end + marker.length;
  if (suffixPos > limit || !source.startsWith(marker, end)) return false;
  if (bracket >= 0) {
    if (suffixPos >= limit) return false;
    const nextChar = source.charAt(suffixPos);
    return (
      nextChar === ')]}'.charAt(bracket) ||
      (regionLength >= 2 &&
        (REGIONAL_SYMBOL_FOLLOW_PUNCTUATION.includes(nextChar) || DOLLAR_WHITESPACE.test(nextChar)))
    );
  }
  return marker !== '' && beforeIsSep;
};

const isCurrencyLikeInlineMath = (
  content: string,
  source: string,
  start: number,
  end: number,
  limit: number
): boolean => {
  const amount = CURRENCY_AMOUNT_START.exec(content);
  if (!amount) return false;

  const afterAmount = content.slice(amount[0].length);
  const trimmed = trimAsciiWhitespace(afterAmount);
  if (trimmed === '' || CURRENCY_UNIT.test(trimmed) || CURRENCY_RANGE.test(trimmed)) return true;

  const rangeTail = CURRENCY_RANGE_START.exec(afterAmount);
  const afterRange = afterAmount.slice(rangeTail?.[0].length ?? 0);
  const rateSuffix = RATE_SUFFIX_START.exec(afterRange);
  const rest = afterRange.slice(rateSuffix?.[0].length ?? 0);
  return (
    completedFormattedPrice(source, start, rest) ||
    closingDollarIsCurrencySymbol(content, source, end, limit)
  );
};

/** The MindRoom backend's inline `$...$` boundaries. `end` is exclusive, as is `limit`. */
export const matchInlineDollar = (
  source: string,
  start: number,
  limit?: number
): { end: number; content: string } | null => {
  const endLimit = Math.min(limit ?? source.length, source.length);
  if (!(start >= 0 && start < endLimit - 1) || source[start] !== '$') return null;
  // A decimal digit may span two UTF-16 code units.
  const before = Array.from(source.slice(Math.max(0, start - 2), start)).at(-1) ?? '';
  if (before === '$' || isDollarBoundaryWordChar(before)) return null;
  const next = source.charAt(start + 1);
  if (next === '$' || DOLLAR_WHITESPACE.test(next) || isEscaped(source, start)) {
    return null;
  }

  let pos = start + 1;
  while (pos < endLimit) {
    const char = source.charAt(pos);
    if ('\n\r`'.includes(char)) return null;
    if (char === '$') break; // Decide at the first unescaped dollar, even when it cannot close math.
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
  ) {
    return null;
  }
  const content = source.slice(start + 1, pos);
  return isCurrencyLikeInlineMath(content, source, start, end, endLimit) ? null : { end, content };
};
