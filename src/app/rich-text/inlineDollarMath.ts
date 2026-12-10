const ASCII_WHITESPACE = /[ \t\n\r\f\v]/;
const ASCII_ALPHANUMERIC = /[A-Za-z0-9]/;
const ASCII_LETTER = /[A-Za-z]/;
const FORMATTING_MARKERS = ['***', '___', '**', '__', '~~', '*', '_'];
const SCRIPTED_VARIABLE = /^[A-Za-z](?:[\^_](?:[A-Za-z0-9]|\{[^{}]+\}))+$/;
const INTEGRAL_COMMANDS = new Set(['int', 'iint', 'iiint', 'oint', 'oiint', 'oiiint']);
const COEFFICIENT_GROUP = /^\([ \t]*[A-Za-z0-9]+(?:[ \t]*[-+*/=][ \t]*[A-Za-z0-9]+)+[ \t]*\)/;
const CURRENCY_AMOUNT = /(?:\.\d+|(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d+)?)/;
const CURRENCY_AMOUNT_START = new RegExp(`^${CURRENCY_AMOUNT.source}`);
const BILLING_SUFFIX = '/(?:hour|hr|day|week|wk|month|mo|year|yr)';
const BILLING_SUFFIX_START = new RegExp(`^${BILLING_SUFFIX}`, 'i');
const CURRENCY_UNIT =
  /^(?:(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|BRL|MXN)\b|(?:bucks?|cents?|dollars?)\b|\/[A-Za-z][A-Za-z0-9-]*$)/i;
// A regional dollar sign in a parenthetical identifies a rate regardless of its billing unit.
const CURRENCY_RANGE = new RegExp(
  String.raw`^[-–]\s*\\?\$?${CURRENCY_AMOUNT.source}(?:$|${BILLING_SUFFIX}$|` +
    String.raw`/[A-Za-z][A-Za-z0-9-]*\s+\((?:\*{1,3}|_{1,3}|~~)?(?:US|CA|AU|NZ|HK|SG|NT|MX|[ACRS])$)`,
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

// Trim in linear time, even if a long whitespace run falls in the middle.
const trimAsciiWhitespace = (text: string): string => {
  let start = 0;
  let end = text.length;
  while (ASCII_WHITESPACE.test(text.charAt(start))) start += 1;
  while (end > start && ASCII_WHITESPACE.test(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
};

const hasLooseProse = (text: string): boolean => {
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
      const end = skipAsciiLetters(text, pos);
      if (end - pos >= 2 && !/[(_^]/.test(text.charAt(end))) {
        // A terminal differential needs an explicit integral or a preceding scripted variable.
        const variable = text.charAt(pos + 1);
        if (
          end !== text.length ||
          end - pos !== 2 ||
          text[pos] !== 'd' ||
          variable < 'a' ||
          variable > 'z'
        ) {
          return true;
        }
        if (hasIntegral) return false;
        let tokenStart = wsStart;
        while (tokenStart > 0 && !ASCII_WHITESPACE.test(text.charAt(tokenStart - 1))) {
          tokenStart -= 1;
          if (text[tokenStart] === '}') {
            // Spaces inside a non-nested braced script do not end the token.
            tokenStart = tokenStart > 0 ? text.lastIndexOf('{', tokenStart - 1) : -1;
            if (tokenStart < 0) return true;
          }
        }
        if (!SCRIPTED_VARIABLE.test(text.slice(tokenStart, wsStart))) return true;
      }
      pos = end;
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
    const billingSuffix = BILLING_SUFFIX_START.exec(afterAmount);
    const priceTail = afterAmount.slice(billingSuffix?.[0].length ?? 0);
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
  if ('/([{'.includes(content.charAt(last)) && !isEscaped(content, last)) return true;
  return hasLooseProse(afterAmount);
};

/** The MindRoom backend's inline `$...$` boundaries. `end` is exclusive, as is `limit`. */
export const matchInlineDollar = (
  source: string,
  start: number,
  limit?: number
): { end: number; content: string } | null => {
  const endLimit = Math.min(limit ?? source.length, source.length);
  if (!(start >= 0 && start < endLimit) || source[start] !== '$') return null;
  const before = source.charAt(start - 1);
  if (before === '$' || ASCII_ALPHANUMERIC.test(before) || isEscaped(source, start)) return null;
  if (start + 1 >= endLimit || source[start + 1] === '$' || /\s/.test(source.charAt(start + 1))) {
    return null;
  }

  for (let pos = start + 1; pos < endLimit; pos += 1) {
    const char = source[pos];
    if (char === '\\' && pos + 1 < endLimit) {
      pos += 1;
      if (source[pos] === '\n' || source[pos] === '\r') return null;
      continue;
    }
    if (char === '\n' || char === '\r' || char === '`') return null;
    if (char !== '$') continue;

    // Decide at the first unescaped dollar, even if it fails as a closer.
    if (pos + 1 < endLimit) {
      const after = source.charAt(pos + 1);
      if (after === '$' || ASCII_ALPHANUMERIC.test(after)) return null;
    }
    if (pos === start + 1 || /\s/.test(source.charAt(pos - 1))) return null;
    const content = source.slice(start + 1, pos);
    return isCurrencyLikeInlineMath(content, source, start) ? null : { end: pos + 1, content };
  }
  return null;
};
