const ASCII_WHITESPACE = /[ \t\n\r\f\v]/;
const ASCII_ALPHANUMERIC = /[A-Za-z0-9]/;
const ASCII_LETTER = /[A-Za-z]/;
const FORMATTING_MARKERS = ['***', '___', '**', '__', '~~', '*', '_'];
const SCRIPTED_VARIABLE = /^[A-Za-z](?:[\^_](?:[A-Za-z0-9]|\{[^{}]+\}))+$/;
const INTEGRAL_COMMANDS = new Set(['int', 'iint', 'iiint', 'oint', 'oiint', 'oiiint']);
const COEFFICIENT_GROUP = /^\([ \t]*[A-Za-z0-9]+(?:[ \t]*[-+*/=][ \t]*[A-Za-z0-9]+)+[ \t]*\)/;
const CURRENCY_AMOUNT = /(?:\.\d+|(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d+)?)/;
const CURRENCY_AMOUNT_START = new RegExp(`^${CURRENCY_AMOUNT.source}`);
const RATE_SUFFIX_START = /^\/[A-Za-z][A-Za-z0-9-]*/;
const CURRENCY_UNIT =
  /^(?:(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|BRL|MXN)\b|(?:bucks?|cents?|dollars?)\b|\/[A-Za-z][A-Za-z0-9-]*$)/i;
const DOLLAR_WHITESPACE = /\s/;
const CURRENCY_RANGE = new RegExp(
  String.raw`^[-–]\s*\\?\$?${CURRENCY_AMOUNT.source}(?:/(?:hr|hour|day|wk|week|mo|month|yr|year))?$`,
  'i'
);
const TRAILING_CURRENCY_OPENER = /[([](?:\*{1,3}|_{1,3}|~~)?[A-Za-z]{0,3}$/;

const isEscaped = (source: string, pos: number): boolean => {
  let start = pos;
  while (start > 0 && source[start - 1] === '\\') start -= 1;
  return (pos - start) % 2 === 1;
};

const skipAsciiLetters = (text: string, pos: number): number => {
  while (ASCII_LETTER.test(text.charAt(pos))) pos += 1;
  return pos;
};

// Trim in linear time, even if a long whitespace run falls in the middle.
const trimAsciiWhitespace = (text: string): string => {
  let start = 0;
  let end = text.length;
  while (ASCII_WHITESPACE.test(text.charAt(start))) start += 1;
  while (end > start && ASCII_WHITESPACE.test(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
};

const isTerminalDifferential = (
  text: string,
  pos: number,
  wordEnd: number,
  wsStart: number,
  hasIntegral: boolean
): boolean => {
  const variable = text.charAt(pos + 1);
  if (
    wordEnd !== text.length ||
    wordEnd - pos !== 2 ||
    text[pos] !== 'd' ||
    variable < 'a' ||
    variable > 'z'
  ) {
    return false;
  }
  if (hasIntegral) return true;
  let tokenStart = wsStart;
  while (tokenStart > 0 && !ASCII_WHITESPACE.test(text.charAt(tokenStart - 1))) {
    tokenStart -= 1;
    if (text[tokenStart] === '}') {
      // The scripted-variable pattern allows only non-nested braced scripts.
      tokenStart = tokenStart > 0 ? text.lastIndexOf('{', tokenStart - 1) : -1;
      if (tokenStart < 0) return false;
    }
  }
  return SCRIPTED_VARIABLE.test(text.slice(tokenStart, wsStart));
};

const hasLooseProseWord = (text: string): boolean => {
  let depth = 0;
  let hasIntegral = false;
  // An arithmetic group attached to a coefficient is not a spaced price annotation.
  const group = COEFFICIENT_GROUP.exec(text);
  for (let pos = group?.[0].length ?? 0; pos < text.length;) {
    const char = text[pos];
    if (char === '\\') {
      // Skip a TeX control word or one escaped character.
      const end = skipAsciiLetters(text, pos + 1);
      if (depth === 0) hasIntegral ||= INTEGRAL_COMMANDS.has(text.slice(pos + 1, end));
      pos = Math.max(pos + 2, end);
      continue;
    }
    if (char === '{') depth += 1;
    else if (char === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ASCII_WHITESPACE.test(text.charAt(pos))) {
      const wsStart = pos;
      do {
        pos += 1;
      } while (ASCII_WHITESPACE.test(text.charAt(pos)));
      const wordEnd = skipAsciiLetters(text, pos);
      if (wordEnd - pos >= 2 && !/[(_^]/.test(text.charAt(wordEnd))) {
        // A terminal differential needs an integral command or a preceding scripted variable.
        return !isTerminalDifferential(text, pos, wordEnd, wsStart, hasIntegral);
      }
      pos = wordEnd;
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

  // Match the longest formatting marker first, without slicing the source prefix.
  const marker = FORMATTING_MARKERS.find((run) => source.endsWith(run, start));
  if (marker) {
    const rateSuffix = RATE_SUFFIX_START.exec(afterAmount);
    const priceTail = afterAmount.slice(rateSuffix?.[0].length ?? 0);
    const afterMarker = priceTail.charAt(marker.length);
    if (
      priceTail.startsWith(marker) &&
      afterMarker !== marker[0] &&
      !ASCII_ALPHANUMERIC.test(afterMarker)
    ) {
      return true;
    }
  }

  const trimmed = trimAsciiWhitespace(afterAmount);
  if (trimmed === '' || CURRENCY_UNIT.test(trimmed) || CURRENCY_RANGE.test(trimmed)) return true;
  const last = content.length - 1;
  if ('/{'.includes(content.charAt(last)) && !isEscaped(content, last)) return true;
  // The candidate's closing dollar can start a currency annotation instead.
  const opener = TRAILING_CURRENCY_OPENER.exec(content);
  if (opener && !isEscaped(content, opener.index)) return true;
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
  return isCurrencyLikeInlineMath(content, source, start) ? null : { end, content };
};
