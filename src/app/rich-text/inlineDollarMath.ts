const ASCII_WHITESPACE = /[ \t\n\r\f\v]/;
const ASCII_ALPHANUMERIC = /[A-Za-z0-9]/;
const ASCII_LETTER = /[A-Za-z]/;
const FORMATTING_MARKERS = ['***', '___', '**', '__', '~~', '*', '_'];
const SCRIPTED_VARIABLE = /^[A-Za-z](?:[\^_](?:[A-Za-z0-9]|\{[^{}]+\}))+$/;
const CURRENCY_AMOUNT_START = /^(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d+)?/;
const CURRENCY_UNIT =
  /^(?:(?:USD|EUR|GBP|CAD|AUD|JPY|CHF|CNY|INR|BRL|MXN)\b|(?:bucks?|cents?|dollars?)\b|\/[A-Za-z][A-Za-z0-9-]*$)/i;
const CURRENCY_RANGE = /^[-–]\s*\\?\$?(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d+)?$/;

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
  for (let pos = 0; pos < text.length;) {
    const char = text[pos];
    if (char === '\\') {
      // Skip a TeX control word or one escaped character.
      pos = Math.max(pos + 2, skipAsciiLetters(text, pos + 1));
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
        // Exempt only a terminal differential immediately after a scripted variable.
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
        let tokenStart = wsStart;
        while (tokenStart > 0 && !ASCII_WHITESPACE.test(text.charAt(tokenStart - 1))) {
          tokenStart -= 1;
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
  if (marker && afterAmount.startsWith(marker)) {
    const afterMarker = afterAmount.charAt(marker.length);
    if (afterMarker !== marker[0] && !ASCII_ALPHANUMERIC.test(afterMarker)) return true;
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
  if (
    start + 1 >= endLimit ||
    source[start + 1] === '$' ||
    ASCII_WHITESPACE.test(source.charAt(start + 1))
  ) {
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
    if (pos === start + 1 || ASCII_WHITESPACE.test(source.charAt(pos - 1))) return null;
    const content = source.slice(start + 1, pos);
    return isCurrencyLikeInlineMath(content, source, start) ? null : { end: pos + 1, content };
  }
  return null;
};
