const ASCII_WHITESPACE = /[ \t\n\r\f\v]/;
const ASCII_ALPHANUMERIC = /[A-Za-z0-9]/;
const ASCII_LETTER = /[A-Za-z]/;
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
const PRICE_SEPARATORS = '\u2014\u2013,:;+.-';
const TEX_SPACING_SYMBOLS = ',:;! ';
const ARITHMETIC_OPERATORS = new Set('+-*/=');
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

const isEscaped = (source: string, pos: number): boolean => {
  let start = pos;
  while (start > 0 && source[start - 1] === '\\') start -= 1;
  return (pos - start) % 2 === 1;
};

const skipAsciiLetters = (text: string, pos: number): number => {
  while (ASCII_LETTER.test(text.charAt(pos))) pos += 1;
  return pos;
};

const skipAsciiWhitespace = (text: string, pos: number): number => {
  while (ASCII_WHITESPACE.test(text.charAt(pos))) pos += 1;
  return pos;
};

// Trim in linear time, even if a long whitespace run falls in the middle.
const trimAsciiWhitespace = (text: string): string => {
  const start = skipAsciiWhitespace(text, 0);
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
  if (!size || ASCII_ALPHANUMERIC.test(rest.charAt(size))) return false;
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

const skipPriceLayout = (rest: string, allowMarkers: boolean): number => {
  let pos = 0;
  while (pos < rest.length) {
    const char = rest.charAt(pos);
    if (ASCII_WHITESPACE.test(char) || PRICE_SEPARATORS.includes(char)) pos += 1;
    else if (rest.startsWith('\\\\', pos)) pos += 2;
    else {
      const end = allowMarkers ? markerEnd(rest, pos) : pos;
      if (end === pos) break;
      pos = end;
    }
  }
  return pos;
};

const priceToSymbolBridge = (rest: string, source: string, end: number, limit: number): boolean => {
  // A bracket may introduce a currency symbol, with optional emphasis and region.
  let pos = skipPriceLayout(rest, true);
  if (pos < rest.length && '([{'.includes(rest.charAt(pos))) {
    pos = markerEnd(rest, pos + 1);
    if (rest.length - pos <= 3 && skipAsciiLetters(rest, pos) === rest.length) return true;
  }

  // Without a bracket, require both a separator and evidence after the dollar.
  pos = skipPriceLayout(rest, false);
  const next = markerEnd(rest, pos);
  if (!pos || next === pos || rest.length - next > 3 || /[^A-Z]/.test(rest.slice(next)))
    return false;
  return (
    (end + 1 < limit && source.charAt(end) === '/' && ASCII_LETTER.test(source.charAt(end + 1))) ||
    (end + next - pos <= limit && source.startsWith(rest.slice(pos, next), end))
  );
};

const hasLooseProseWord = (text: string): boolean => {
  let coeffParenDepth = text.startsWith('(') ? 1 : 0;
  let pos = coeffParenDepth;
  let lastNonWs = coeffParenDepth ? '(' : '';
  let depth = 0;
  let hasProse = false;
  let afterTexSpace = false;
  let factorHasScript = false;
  while (pos < text.length) {
    const char = text.charAt(pos);
    if (char === '\\') {
      if (skipAsciiLetters(text, pos + 1) - pos > 2) return false; // Explicit TeX overrides loose prose, even inside braces.
      if (depth === 0) {
        afterTexSpace = pos + 1 < text.length && TEX_SPACING_SYMBOLS.includes(text.charAt(pos + 1));
        lastNonWs = '';
      }
      pos += 2;
      continue;
    }
    if (char === '{' || char === '}') {
      depth = char === '{' ? depth + 1 : Math.max(0, depth - 1);
      afterTexSpace = false;
      pos += 1;
      continue;
    }
    if (depth > 0) {
      pos += 1;
      continue;
    }

    if (coeffParenDepth && (char === '(' || char === ')')) {
      coeffParenDepth += char === '(' ? 1 : -1;
    }
    const whitespaceEnd = skipAsciiWhitespace(text, pos);
    if (whitespaceEnd > pos) {
      const prevFactorHasScript = factorHasScript;
      factorHasScript = false;
      pos = whitespaceEnd;
      const wordEnd = skipAsciiLetters(text, pos);
      if (wordEnd > pos) {
        const licensedCoeff = coeffParenDepth > 0 && ARITHMETIC_OPERATORS.has(lastNonWs);
        const variable = text.charAt(pos + 1);
        const isDiff =
          wordEnd - pos === 2 && text.charAt(pos) === 'd' && variable >= 'a' && variable <= 'z';
        const licensedDiff =
          isDiff && (afterTexSpace || (wordEnd === text.length && prevFactorHasScript));
        hasProse ||=
          wordEnd - pos >= 2 &&
          !/[(_^]/.test(text.charAt(wordEnd)) &&
          !(licensedCoeff || licensedDiff);
        afterTexSpace = false;
        lastNonWs = text.charAt(wordEnd - 1);
        pos = wordEnd;
      }
      continue;
    }
    factorHasScript ||= char === '^' || char === '_';
    afterTexSpace = false;
    lastNonWs = char;
    pos += 1;
  }
  return hasProse;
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
  if (
    completedFormattedPrice(source, start, rest) ||
    priceToSymbolBridge(rest, source, end, limit)
  ) {
    return true;
  }
  const last = content.length - 1;
  if ('/{'.includes(content.charAt(last)) && !isEscaped(content, last)) return true;
  return hasLooseProseWord(afterAmount);
};

/** The MindRoom backend's inline `$...$` boundaries. `end` is exclusive, as is `limit`. */
export const matchInlineDollar = (
  source: string,
  start: number,
  limit?: number
): { end: number; content: string } | null => {
  const endLimit = Math.min(limit ?? source.length, source.length);
  if (!(start >= 0 && start < endLimit - 1) || source[start] !== '$') return null;
  const before = source.charAt(start - 1);
  if (before === '$' || ASCII_ALPHANUMERIC.test(before)) return null;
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
  const after = end < endLimit ? source.charAt(end) : '';
  if (
    pos === endLimit ||
    DOLLAR_WHITESPACE.test(source.charAt(pos - 1)) ||
    after === '$' ||
    ASCII_ALPHANUMERIC.test(after)
  ) {
    return null;
  }
  const content = source.slice(start + 1, pos);
  return isCurrencyLikeInlineMath(content, source, start, end, endLimit) ? null : { end, content };
};
