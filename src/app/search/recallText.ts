import type { KeywordEntry, KeywordText } from '../event-store/cache/keywordEntries';

export function splitRecallText(text: string) {
  const parts: { start: number; end: number }[] = [];
  let start = 0;
  const cutsPair = (at: number) =>
    /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(text.slice(at - 1, at + 1));
  while (start < text.length) {
    let end = Math.min(start + 800, text.length);
    if (end < text.length) {
      const nearEnd = text.slice(end - 150, end);
      const boundary = Math.max(
        nearEnd.lastIndexOf('. '),
        nearEnd.lastIndexOf('? '),
        nearEnd.lastIndexOf('! ')
      );
      if (boundary >= 0) end += boundary + 1 - 150;
      if (cutsPair(end)) end--;
    }
    parts.push({ start, end });
    if (end === text.length) break;
    start = end - 100;
    if (cutsPair(start)) start--;
  }
  return parts;
}

export const recallPut = ({ key, text, timestamp: ts, stamp }: KeywordEntry) => ({
  key,
  text,
  ts,
  starts: splitRecallText(text).map(({ start }) => start),
  stamp,
});

export const recallPassage = ({ starts, offsets }: KeywordText, at: number) =>
  starts[offsets.findLastIndex((offset) => offset <= at)] ?? 0;
