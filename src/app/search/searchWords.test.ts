import { describe, expect, it } from 'vitest';
import { cpuNow } from '../../test/utils/cpuNow';
import { createWholeWordRegex, splitSearchTerms } from './searchWords';

describe('splitSearchTerms', () => {
  it('splits at script transitions and punctuation, keeping CJK runs intact', () => {
    expect(splitSearchTerms(' 修复bug了_サーバー42-中文.αβ café ')).toEqual([
      '修复',
      'bug',
      '了',
      'サーバー',
      '42',
      '中文',
      'αβ',
      'café',
    ]);
    expect(splitSearchTerms('a\u{20000}\u{3FFFF}b 한글24')).toEqual([
      'a',
      '\u{20000}\u{3FFFF}',
      'b',
      '한글24',
    ]);
    expect(splitSearchTerms(' _.🙂 ')).toEqual([]);
  });
});

describe('createWholeWordRegex', () => {
  it('ignores duplicate and empty alternatives without creating zero-width matches', () => {
    expect('人工智能人工'.match(createWholeWordRegex(['', '人工', '人工智能', '人工']))).toEqual([
      '人工智能',
      '人工',
    ]);
    expect('word'.match(createWholeWordRegex(['', '']))).toBeNull();
  });

  it('finds a mixed-script match in linear time among many near misses', () => {
    const text = `${'修复bugs修复debug了'.repeat(20_000)}修复bug了`;
    const regex = createWholeWordRegex(['修复bug', 'bug']);
    const start = cpuNow();
    const matches = text.match(regex);
    expect(cpuNow() - start).toBeLessThan(100);
    expect(matches).toEqual(['修复bug']);
  });
});
