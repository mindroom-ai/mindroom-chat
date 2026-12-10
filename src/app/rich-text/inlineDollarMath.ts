const ASCII_WHITESPACE = /[ \t\n\r\f\v]/;
const ASCII_ALPHANUMERIC = /[A-Za-z0-9]/;
const ASCII_LETTER = /[A-Za-z]/;
const TEX_CONTROL_WORD = /(?:^|[^\\])(?:\\\\)*\\[A-Za-z]{2,}/;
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
const CURRENCY_AMOUNT = /(?:\.\d{2,}|(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d+)?)/;
const CURRENCY_AMOUNT_START = new RegExp(`^${CURRENCY_AMOUNT.source}`);
// The tail already accepts more letters; consume only the two required letters up front.
const RATE_SUFFIX = /\/[A-Za-z]{2}[A-Za-z0-9-]*/;
const RATE_SUFFIX_START = new RegExp(`^${RATE_SUFFIX.source}`);
const CURRENCY_WORD = /(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|BRL|MXN|bucks?|cents?|dollars?)/;
const CURRENCY_UNIT = new RegExp(`^(?:${CURRENCY_WORD.source}|${RATE_SUFFIX.source})$`, 'i');
const FORMATTED_CURRENCY_WORD = new RegExp(
  String.raw`^${ASCII_WHITESPACE.source}+${CURRENCY_WORD.source}\b`,
  'i'
);
const DOLLAR_WHITESPACE = /\s/;
const CURRENCY_RANGE_START = new RegExp(String.raw`^[-–]\s*\\?\$?${CURRENCY_AMOUNT.source}`);
const CURRENCY_RANGE = new RegExp(
  String.raw`${CURRENCY_RANGE_START.source}(?:(?:/(?:hr|hour|day|wk|week|mo|month|yr|year))?$|\s+per\s+[A-Za-z])`,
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
  const currencyWord = FORMATTED_CURRENCY_WORD.exec(rest);
  const markerPos = currencyWord?.[0].length ?? 0;
  const end = markerEnd(rest, markerPos);
  const size = end - markerPos;
  const afterMarker = rest.charAt(end);
  const completesPrice =
    afterMarker === '' ||
    ASCII_WHITESPACE.test(afterMarker) ||
    FORMATTED_PRICE_FOLLOW_PUNCTUATION.includes(afterMarker);
  if (size < 2 || !completesPrice) return false;
  const marker = rest.charAt(markerPos);
  let rawStart = start;
  while (rawStart > 0 && start - rawStart < 4 && source.charAt(rawStart - 1) === marker)
    rawStart -= 1;
  const openStart = isEscaped(source, rawStart) ? rawStart + 1 : rawStart;
  const openSize = start - openStart;
  return marker === '~' ? openSize === 2 : size <= openSize && openSize <= 3;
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

const hasUnmatchedOpener = (content: string, limit: number, closing = ''): boolean => {
  const depth = [0, 0, 0];
  let pos = 0;
  while (pos < limit) {
    const char = content.charAt(pos);
    if (char === '\\') {
      pos += 2;
      continue;
    }
    const opener = '([{'.indexOf(char);
    const closer = ')]}'.indexOf(char);
    if (opener >= 0) depth[opener] = (depth[opener] ?? 0) + 1;
    else if (closer >= 0) depth[closer] = Math.max(0, (depth[closer] ?? 0) - 1);
    pos += 1;
  }
  return closing === '' ? depth.some(Boolean) : (depth[')]}'.indexOf(closing)] ?? 0) > 0;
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
    return (
      bracket >= 0 ||
      (beforeIsSep && (marker !== '' || (regionLength >= 2 && !TEX_CONTROL_WORD.test(content))))
    );
  }

  const suffixPos = end + marker.length;
  if (suffixPos > limit || !source.startsWith(marker, end)) return false;
  const nextChar = suffixPos < limit ? source.charAt(suffixPos) : '';
  const followsRegion =
    nextChar !== '' &&
    (REGIONAL_SYMBOL_FOLLOW_PUNCTUATION.includes(nextChar) || DOLLAR_WHITESPACE.test(nextChar));
  if (bracket >= 0) {
    return nextChar === ')]}'.charAt(bracket) || (regionLength >= 2 && followsRegion);
  }
  const afterProseDash =
    regionLength >= 2 &&
    idx >= 3 &&
    DOLLAR_WHITESPACE.test(before) &&
    '\u2014\u2013'.includes(content.charAt(idx - 2)) &&
    DOLLAR_WHITESPACE.test(content.charAt(idx - 3));
  return (
    (afterProseDash && (nextChar === '' || followsRegion)) ||
    (beforeIsSep &&
      (marker !== '' ||
        (regionLength >= 2 &&
          ((nextChar !== '' &&
            ')]}'.includes(nextChar) &&
            hasUnmatchedOpener(content, idx, nextChar)) ||
            (followsRegion && hasUnmatchedOpener(content, idx))))))
  );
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
    /\p{Nd}/u.test(after) ||
    (pos > start + 2 && next === '/' && ASCII_LETTER.test(source.charAt(start + 2))) ||
    (pos > start + 1 &&
      '([{'.includes(source.charAt(pos - 1)) &&
      !isEscaped(source, pos - 1) &&
      ASCII_LETTER.test(after))
  ) {
    return null;
  }
  const content = source.slice(start + 1, pos);
  return isCurrencyLikeInlineMath(content, source, start, end, endLimit) ? null : { end, content };
};
