export type CountWrappedLinesOptions = {
  /** Skip empty/whitespace-only lines and measure trimmed line length. */
  trim?: boolean;
  /** Stop counting once this many lines are reached. */
  maxLines?: number;
};

/** Counts visual lines a string wraps into at `wrapChars` characters per line. */
export const countWrappedLines = (
  text: string,
  wrapChars: number,
  options?: CountWrappedLinesOptions
): number => {
  const wrap = wrapChars > 1 ? wrapChars : 1;
  const trim = options?.trim ?? false;
  const maxLines = options?.maxLines ?? Infinity;
  if (maxLines <= 0) return 0;
  let lines = 0;
  let start = 0;
  for (let i = 0; i <= text.length; i += 1) {
    if (i === text.length || text.charCodeAt(i) === 10) {
      const len = trim ? text.slice(start, i).trim().length : i - start;
      if (len > 0) lines += Math.ceil(len / wrap);
      else if (!trim) lines += 1;
      start = i + 1;
      if (lines >= maxLines) return maxLines;
    }
  }
  return lines;
};
