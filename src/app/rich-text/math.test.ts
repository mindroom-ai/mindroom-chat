import { describe, expect, it } from 'vitest';
import { findDisplayLatexBlockMatch, tokenizeTextWithLatex } from './math';
import { cpuNow } from '../../test/utils/cpuNow';

it('recognizes a portable UI link even when preview math runs before message rendering', () => {
  expect(tokenizeTextWithLatex('Preview $x$ first.')).toContainEqual({
    type: 'math',
    content: 'x',
    displayMode: false,
    sourceLength: 3,
  });
  const href = 'mindroom://ui/settings';
  expect(tokenizeTextWithLatex(href)).toEqual([{ type: 'url', content: href }]);
});

describe('inline math', () => {
  it.each([
    ['The price is $$a_1 + b_1$ per seat.', 'The price is $', 'a_1 + b_1', ' per seat.'],
    ['$$p_0$ is the price', '$', 'p_0', ' is the price'],
  ])('typesets inline math after a literal dollar in %j', (source, before, latex, after) => {
    expect(tokenizeTextWithLatex(source)).toEqual([
      { type: 'text', content: before },
      { type: 'math', content: latex, displayMode: false, sourceLength: latex.length + 2 },
      { type: 'text', content: after },
    ]);
  });

  it('does not treat paired double dollars as inline delimiters', () => {
    const inline = 'An inline $$x^2$$ stays literal.';
    expect(tokenizeTextWithLatex(inline)).toEqual([{ type: 'text', content: inline }]);
    expect(tokenizeTextWithLatex('$$x^2$$')).toEqual([
      { type: 'math', content: 'x^2', displayMode: true, sourceLength: 7 },
    ]);
  });

  it('does not let a per-dollar unit consume nearby inline math', () => {
    expect(tokenizeTextWithLatex('Rate: $/unit; see ($x$).')).toEqual([
      { type: 'text', content: 'Rate: $/unit; see (' },
      { type: 'math', content: 'x', displayMode: false, sourceLength: 3 },
      { type: 'text', content: ').' },
    ]);
  });
});

describe('display math', () => {
  it('rejects unclosed $$ openers without rescanning the rest of the text', () => {
    expect(tokenizeTextWithLatex('a\n$$x\n`b`\n$$\ny\n$$')).toEqual([
      { type: 'text', content: 'a\n$$x\n' },
      { type: 'verbatim', content: '`b`' },
      { type: 'text', content: '\n' },
      { type: 'math', content: 'y', displayMode: true, sourceLength: 7 },
    ]);
    expect(findDisplayLatexBlockMatch('a\n$$x\n`b`\n$$\ny\n$$')).toMatchObject({
      latex: 'y',
      start: 10,
      end: 17,
    });

    // Each opener scanned to the end of the text for its closing `$$`.
    const unclosed = '$$x\n'.repeat(16_000);
    const start = cpuNow();
    expect(tokenizeTextWithLatex(unclosed)).toEqual([{ type: 'text', content: unclosed }]);
    expect(findDisplayLatexBlockMatch(unclosed)).toBeUndefined();
    expect(cpuNow() - start).toBeLessThan(500);
  });
});
