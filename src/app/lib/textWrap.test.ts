import { describe, expect, it } from 'vitest';
import { countWrappedLines } from './textWrap';

describe('countWrappedLines', () => {
  it('preserves blank lines by default and skips them when trim is enabled', () => {
    expect(countWrappedLines('', 10)).toBe(1);
    expect(countWrappedLines('a\n\nb', 10)).toBe(3);
    expect(countWrappedLines('a\n', 10)).toBe(2);
    expect(countWrappedLines('', 10, { trim: true })).toBe(0);
    expect(countWrappedLines('  \n\t\n  ', 10, { trim: true })).toBe(0);
    expect(countWrappedLines('  abcd  \n\n  ef  ', 4, { trim: true })).toBe(2);
  });

  it('wraps lines at wrapChars boundaries and guards small wrap widths', () => {
    expect(countWrappedLines('abcdefgh', 4)).toBe(2);
    expect(countWrappedLines('abcdefghi', 4)).toBe(3);
    expect(countWrappedLines('   ', 2)).toBe(2);
    expect(countWrappedLines('abc', 0)).toBe(3);
  });

  it('stops counting at maxLines', () => {
    expect(countWrappedLines('a\nb\nc\nd', 10, { maxLines: 2 })).toBe(2);
    expect(countWrappedLines('a\nb', 10, { maxLines: 0 })).toBe(0);
    expect(countWrappedLines('a'.repeat(50), 4, { maxLines: 9 })).toBe(9);
  });
});
