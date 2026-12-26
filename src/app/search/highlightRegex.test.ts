import { describe, expect, it } from 'vitest';
import { findFirstHighlight, makeHighlightRegex } from './highlightRegex';

const marked = (text: string, highlights: string[]): string[] => {
  const regex = makeHighlightRegex(highlights);
  return regex ? [...text.matchAll(regex)].map((match) => `${match.index}:${match[0]}`) : [];
};

describe('makeHighlightRegex', () => {
  it('ignores empty highlight tokens', () => {
    expect(marked('see mindroom and 024', ['mindroom', '', '024', '   '])).toEqual([
      '4:mindroom',
      '17:024',
    ]);
  });

  it('returns undefined when every highlight token is empty', () => {
    expect(makeHighlightRegex(['', '   '])).toBeUndefined();
  });

  it('marks a highlight only where it stands as a whole word, as the server matches it', () => {
    expect(marked('alpha_beta gamma al be', ['al', 'be'])).toEqual(['17:al', '20:be']);
    expect(marked('gammaal bealpha', ['al', 'be'])).toEqual([]);
  });

  it('treats underscores, hyphens, dots and backticks as word breaks, as the server does', () => {
    expect(marked('alpha_be be-gamma `al`.', ['al', 'be'])).toEqual(['6:be', '9:be', '19:al']);
  });

  it('marks CJK substrings, including single characters and Katakana vowel marks', () => {
    const body = '你的测试 我给你驳回了 需要补充材料';
    expect(marked(body, [' 我给你驳回 ', '了'])).toEqual(['5:我给你驳回', '10:了']);
    expect(marked('新しいサーバー設定です', ['サーバー'])).toEqual(['3:サーバー']);
  });

  it.each([
    ['bug', '2:bug'],
    ['修复', '0:修复'],
    ['修复bug', '0:修复bug'],
  ])('finds %s in mixed-script text', (word, match) => {
    expect(marked('修复bug了', [word])).toEqual([match]);
  });

  it('still requires whole words at spaced-script edges of a highlight', () => {
    expect(marked('修复debug了 修复bugs', ['bug', '修复bug'])).toEqual([]);
    expect(marked('debug修复 bug修复了', ['bug修复'])).toEqual(['8:bug修复']);
    expect(marked('한글을 한글', ['한글'])).toEqual(['4:한글']);
  });

  it('does not require boundaries at supplementary CJK endpoints', () => {
    expect(marked('a\u{20000}\u{2EBF0}b', ['\u{20000}\u{2EBF0}'])).toEqual([
      '1:\u{20000}\u{2EBF0}',
    ]);
  });

  it('matches regardless of case', () => {
    expect(marked('Gamma GAMMA gAmMa', ['gamma'])).toEqual(['0:Gamma', '6:GAMMA', '12:gAmMa']);
  });

  it('keeps non-Latin letters inside a word', () => {
    expect(marked('αλφα λφ', ['λφ'])).toEqual(['5:λφ']);
    expect(marked('café caf', ['caf'])).toEqual(['5:caf']);
    expect(marked('ÉTÉ été', ['été'])).toEqual(['0:ÉTÉ', '4:été']);
  });

  it('counts digits as part of a word', () => {
    expect(marked('al2 2al al-2 be', ['al'])).toEqual(['8:al']);
    expect(marked('v24 24 x240', ['24'])).toEqual(['4:24']);
  });

  it('marks the longer highlight where a shorter one only starts it', () => {
    expect(marked('alpha al', ['al', 'alpha'])).toEqual(['0:alpha', '6:al']);
  });

  it('finds the one real word in a long message full of near misses', () => {
    const body = `${'alpha_gamma '.repeat(9_000)}al`;

    expect(marked(body, ['al', 'gam', 'ph'])).toEqual([`${body.length - 2}:al`]);
  });

  it('ends a word at a combining accent, which the server does not count as a letter', () => {
    expect(marked('cafe\u0301', ['cafe'])).toEqual(['0:cafe']);
    expect(marked('cafe\u0301', ['caf'])).toEqual([]);
  });

  it('keeps a letter outside the Basic Multilingual Plane inside a word', () => {
    expect(marked('al\u{1D400} \u{1D400}al al', ['al'])).toEqual(['10:al']);
  });
});

describe('findFirstHighlight', () => {
  it('finds the first CJK substring in continuous text', () => {
    expect(findFirstHighlight('先测试再修复最后发布', ['修复', '测试'])).toBe(1);
  });

  it('finds the first whole-word match of any highlight, or -1', () => {
    expect(findFirstHighlight('alpha_beta gamma be al', ['al', 'be'])).toBe(17);
    expect(findFirstHighlight('alpha_beta', ['al', 'be'])).toBe(-1);
    expect(findFirstHighlight('alpha', [])).toBe(-1);
  });
});
