import { removeHiddenChars } from 'matrix-js-sdk/lib/utils';
import unhomoglyph from 'unhomoglyph';
import data from 'unhomoglyph/data.json';
import { describe, expect, it, vi } from 'vitest';

const table: Readonly<Record<string, string>> = data;

describe('Matrix SDK display name folding', () => {
  it('matches the original unhomoglyph regex for every mapping and Unicode edge cases', () => {
    const keys = Object.keys(table);
    const originalPattern = new RegExp(
      keys.map((key) => key.replace(/([.?*+^$[\]\\(){}|-])/g, '\\$1')).join('|'),
      'g'
    );
    const inputs = [
      ...keys,
      ...Array.from({ length: 128 }, (_, code) => String.fromCharCode(code)),
      '',
      'MindRoom DevAgent',
      'Bas Nijholt',
      '𝔐indℝoom 0аＯі',
      '👩🏽‍💻m😀𝔐!',
      '\ud800𝔐m\udc00ℝ\udbff!\udfff0',
      'constructor',
      '__proto__',
    ];

    expect(inputs.map(unhomoglyph)).toEqual(
      inputs.map((input) => input.replace(originalPattern, (key) => table[key]!))
    );
  });

  it('folds display names on WebViews without Object.hasOwn', () => {
    const hasOwn = Object.getOwnPropertyDescriptor(Object, 'hasOwn')!;
    let folded: string;
    try {
      Reflect.deleteProperty(Object, 'hasOwn');
      folded = removeHiddenChars('MindRoom DevAgent');
    } finally {
      Object.defineProperty(Object, 'hasOwn', hasOwn);
    }

    expect(folded).toBe('MindRoornDevAgent');
  });

  it('folds display names without running a table-sized regex', () => {
    const replace = vi.spyOn(String.prototype, 'replace');
    let folded: string;
    let largestPattern = 0;
    try {
      folded = removeHiddenChars('MindRoom DevAgent');
      for (const [pattern] of replace.mock.calls) {
        if (pattern instanceof RegExp) {
          largestPattern = Math.max(largestPattern, pattern.source.length);
        }
      }
    } finally {
      replace.mockRestore();
    }

    expect(folded).toBe('MindRoornDevAgent');
    expect(largestPattern).toBeLessThan(1_000);
  });
});
