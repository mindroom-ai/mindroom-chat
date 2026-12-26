import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createInsideUrlTest,
  createWholeWordRegex,
  JUMBO_EMOJI_REG,
  splitSearchTerms,
} from './regex';
import { cpuNow } from '../../test/utils/cpuNow';

// The lookbehind this helper replaces; V8 evaluates it in linear time, so it is the oracle.
const FORMER_URL_LOOKBEHIND = /(?<!(https?|ftp|mailto|magnet):\/\/\S*)/y;
const followsUrlScheme = (text: string, index: number): boolean => {
  FORMER_URL_LOOKBEHIND.lastIndex = index;
  return !FORMER_URL_LOOKBEHIND.test(text);
};

const CORPUS = [
  '',
  'https://example.org/a_b',
  'see https://example.org/**a** and **b**',
  'xhttps://a*b* http://c',
  'mailto://x_y_ magnet://z ftp://f\u00a0g',
  'https:/x http:// ftp:/ :// https:// //',
  'https://a\nb https://c\td',
  'a https://b.c/✅ ✅',
];

// Deterministic pseudo-random texts of tokens that form, break and end URL schemes.
const randomTexts = (count: number): string[] => {
  const tokens = [
    'https',
    'http',
    'ftp',
    'mailto',
    'magnet',
    'x',
    '://',
    ':',
    '/',
    ' ',
    '\n',
    '\u00a0',
    '*',
    '_',
  ];
  let seed = 7;
  const next = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed;
  };
  return Array.from({ length: count }, () =>
    Array.from({ length: 24 }, () => tokens[next() % tokens.length]).join('')
  );
};

describe('createInsideUrlTest', () => {
  it('matches the former URL lookbehind at every position', () => {
    const texts = [...CORPUS, ...randomTexts(500)];
    expect(texts.filter((text) => text.includes('://')).length).toBeGreaterThan(300);
    texts.forEach((text) => {
      const insideUrl = createInsideUrlTest(text);
      for (let index = 0; index <= text.length; index += 1) {
        expect(insideUrl(index), `${JSON.stringify(text)} at ${index}`).toBe(
          followsUrlScheme(text, index)
        );
      }
    });
  });

  it('answers positions tested out of order', () => {
    const text = 'a https://b.c/d e';
    const insideUrl = createInsideUrlTest(text);
    expect(insideUrl(14)).toBe(true);
    expect(insideUrl(1)).toBe(false);
    expect(insideUrl(16)).toBe(false);
    expect(insideUrl(10)).toBe(true);
  });
});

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

describe('JUMBO_EMOJI_REG', () => {
  it.each(['👍', '👍\uFE0F 😀', ':a:', ':party-parrot: 😀 :b_c:', Array(10).fill(':a:').join(' ')])(
    'matches %j',
    (body) => {
      expect(JUMBO_EMOJI_REG.test(body)).toBe(true);
    }
  );

  it.each(['text', ':a: text', Array(11).fill(':a:').join(' '), ':a b:', ':a:b:', ': :'])(
    'does not match %j',
    (body) => {
      expect(JUMBO_EMOJI_REG.test(body)).toBe(false);
    }
  );

  it('rejects many shortcodes followed by text without backtracking', () => {
    // A shortcode could span other shortcodes, so the ten allowed could be split among thirty
    // in millions of ways: this took seconds in V8 and JavaScriptCore.
    const start = cpuNow();
    expect(JUMBO_EMOJI_REG.test(`${':rocket: :white_check_mark: :tada: '.repeat(10)}ok`)).toBe(
      false
    );
    expect(cpuNow() - start).toBeLessThan(100);
  });
});

const listSources = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listSources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });

// A lookbehind that repeats `\S`, `\w`, `\d`, `.` or a negated class can span a whole line of
// ordinary text. JavaScriptCore rescans it at every position: parsing 3.5 kB of file paths
// through the inline Markdown rules took 12.6 s there and under 3 ms in V8.
const UNBOUNDED_LOOKBEHIND =
  /\(\?<[!=](?:[^()]|\([^()]*\))*?(?:\\{1,2}[SwWdD]|\.|\[\^[^\]]*\])(?:[*+]|\{\d+,\})/;

describe('source regexes', () => {
  it('have no lookbehind that repeats a broad character class', () => {
    const sourceDirectory = fileURLToPath(new URL('../..', import.meta.url));
    const offenders = listSources(sourceDirectory).filter((path) =>
      readFileSync(path, 'utf8')
        .split('\n')
        .some((line) => UNBOUNDED_LOOKBEHIND.test(line))
    );
    expect(offenders).toEqual([]);
  });

  it('flags lookbehinds that repeat a broad character class', () => {
    expect(UNBOUNDED_LOOKBEHIND.test("'(?<!(https?|ftp):\\\\/\\\\/\\\\S*)'")).toBe(true);
    expect(UNBOUNDED_LOOKBEHIND.test('/(?<=[^\\s]+)x/')).toBe(true);
    expect(UNBOUNDED_LOOKBEHIND.test('/(?<!a.{2,})x/')).toBe(true);
    expect(UNBOUNDED_LOOKBEHIND.test('/(?<!\\\\)\\*(.+?)\\*/')).toBe(false);
    expect(UNBOUNDED_LOOKBEHIND.test('`(?<![.,:;!/?()[\\]\\s]+)`')).toBe(false);
  });
});
