import { describe, expect, it } from 'vitest';
import { cpuNow } from '../../test/utils/cpuNow';
import { matchInlineDollar } from './inlineDollarMath';

describe('inline dollar math boundaries', () => {
  it.each([
    ['$x$', -1],
    ['$x$', 3],
    ['$', 0],
    ['x$x$', 0],
    ['a$x$', 1],
    ['1$x$', 1],
    ['$$x$', 0],
    ['$$x$', 1],
    [String.raw`\\$$p_0$`, 3],
    ['$$p_0$$', 0],
    ['$$p_0$$', 1],
    [String.raw`\$x$`, 1],
    ['$\u00a0x$', 0],
  ])('rejects invalid openers in %j at %i', (source, start) => {
    expect(matchInlineDollar(source, start)).toBeNull();
  });

  it.each([
    '$x$y + z$',
    '$x$2',
    '$x$$',
    '$x\ufeff$',
    '$x\ny$',
    '$x\\\ry$',
    '$x`y$',
    String.raw`$x\$`,
  ])('does not search past a break or invalid first closer in %j', (source) => {
    expect(matchInlineDollar(source, 0)).toBeNull();
  });

  it.each([
    [String.raw`\\$x$`, 2, 'x'],
    [String.raw`\$$p_0$`, 2, 'p_0'],
    [String.raw`\\\$$p_0$`, 4, 'p_0'],
    [String.raw`$x\$+y$`, 0, String.raw`x\$+y`],
    ['$x\\`y$', 0, 'x\\`y'],
    ['é$x$β', 1, 'x'],
    ['٥$x$٥', 1, 'x'],
    ['𝟙$x$𝟙', 2, 'x'],
    ['\u{11bf1}$x$\u{11bf1}', 2, 'x'],
    ['$\u0085x$', 0, '\u0085x'], // Not JavaScript whitespace.
  ])('keeps matched content verbatim in %j', (source, start, content) => {
    expect(matchInlineDollar(source, start)).toEqual({ end: start + content.length + 2, content });
  });

  it('scans and checks closing boundaries only inside the exclusive limit', () => {
    const source = '[$x$2';
    expect(matchInlineDollar(source, 1, 1)).toBeNull();
    expect(matchInlineDollar(source, 1, 3)).toBeNull();
    expect(matchInlineDollar(source, 1, 4)).toEqual({ end: 4, content: 'x' });
    expect(matchInlineDollar(source, 1, 99)).toBeNull();
    expect(matchInlineDollar('$x$', 0, 99)).toEqual({ end: 3, content: 'x' });
  });
});

describe('inline dollar math currency veto', () => {
  it.each([
    '1234',
    '1,000.00',
    '.50',
    '5 usd',
    '5\u00a0/mo',
    '5–10',
    String.raw`10 - \$20`,
    '5-10/mo',
  ])('keeps a bare amount, currency unit, or price range literal: %s', (price) => {
    expect(matchInlineDollar(`$${price}$`, 0)).toBeNull();
  });

  it.each([
    'Rates from **$5–10 per seat**—$/unit.',
    'Tickets are $5–10; members pay ||$.50||.',
    'Tickets are $5–10 ([$/seat calculator](https://example.org)).',
    '$1 - 2 = -1$',
    '$10 - 5 = 5$',
    '$5-10/x$',
  ])('vetoes a range prefix even with trailing content in %j', (source) => {
    expect(matchInlineDollar(source, source.indexOf('$'))).toBeNull();
  });

  it.each(['5', '5–10'])('does not pair a currency word after $%s with a later rate', (amount) => {
    const source = `It costs $${amount} USD; rate in **$/unit**.`;
    expect(matchInlineDollar(source, source.indexOf('$'))).toBeNull();
  });

  it.each([
    ['It costs $5-10 per seat; rate in **$/unit**.', null],
    ['Tickets are $15–25 each; see **$/seat** pricing.', null],
    ['Plans run $10-20/mo, i.e. **$/month**.', null],
    ['Budget $5-10k per month; rate **$/unit**.', null],
    [String.raw`Price is $5 and **$\frac{1}{2}$**`, String.raw`\frac{1}{2}`],
    [String.raw`Price is $5 and *$\pi$*`, String.raw`\pi`],
    ['Price is $5 and "$/unit"', null],
  ])('does not consume a dollar after an inline opener in %j', (source, followingMath) => {
    const start = source.indexOf('$');
    expect(matchInlineDollar(source, start)).toBeNull();
    if (followingMath !== null) {
      const nextStart = source.indexOf('$', start + 1);
      expect(matchInlineDollar(source, nextStart)).toEqual({
        end: nextStart + followingMath.length + 2,
        content: followingMath,
      });
    }
  });

  it.each(['**$5/mo** —$', '***$5 USD**,$', '___$5__,$', '~~$5~~/$', String.raw`\****$5*** +$`])(
    'keeps completed formatted prices literal in %j',
    (source) => {
      expect(matchInlineDollar(source, source.indexOf('$'))).toBeNull();
    }
  );

  it.each(['/', '(', '{'])(
    'rejects a price ending in unescaped rate/group punctuation %j',
    (punctuation) => {
      expect(matchInlineDollar(`$5 + ${punctuation}$`, 0)).toBeNull();
      const content = `5 + \\${punctuation}`;
      expect(matchInlineDollar(`$${content}$`, 0)).toEqual({ end: content.length + 2, content });
    }
  );

  it.each([
    '**Tickets: $15–25** (US$).',
    'Budget: **up to $5** (US$/seat).',
    '$5 in US$',
    '$5 (CAD$)',
  ])('does not close math at a regional dollar in %j', (source) => {
    expect(matchInlineDollar(source, source.indexOf('$'))).toBeNull();
  });

  it.each([' ', '\u00a0'])('keeps currency literal before a bracket after %j', (space) => {
    expect(matchInlineDollar(`$5${space}[$/unit]`, 0)).toBeNull();
  });

  it.each([
    'x - 2 = -1',
    '(1 - 2) = -1',
    '1 + 2 = 3',
    '2^*',
    '1 + x^*',
    '2 * 3',
    '10"',
    "10'",
    String.raw`1 + \*`,
    String.raw`0 \to \ast`,
    '1/xy + 1',
    String.raw`5\text{ USD}`,
    '2x + 3y',
    String.raw`2 \int_0^1 x\, dx`,
    String.raw`2\, dx\, dy`,
    String.raw`2 \int_0^1 \int_0^1 xy\, dx\, dy`,
    '1 + 2 xy',
    String.raw`10 \text{{ sample words} in braces}`,
    String.raw`2(ab + bc + ca)\,\mathrm{cm}^2`,
    String.raw`1 \le xyz \le 8`,
    '1 ft = 30.48 cm',
    String.raw`2 \cdot AB \cdot CD`,
    '2 sin x',
    String.raw`2x \in ]0,\,1[`,
    String.raw`2 \in \left[0;\,3\right[`,
    '2 + us',
    '2 sin(x) + log_2 x + abc^2',
  ])('preserves numeric-leading math: %s', (content) => {
    expect(matchInlineDollar(`$${content}$`, 0)).toEqual({ end: content.length + 2, content });
  });

  it.each([
    '*$2*(x+1)$*',
    '*$2* (x+1)$*',
    '*$2*3$*',
    '**$2*** +$',
    '****$2** +$',
    String.raw`\**$2** +$`,
  ])('does not veto multiplication or partial emphasis runs in %j', (source) => {
    const start = source.indexOf('$');
    const end = source.lastIndexOf('$') + 1;
    expect(matchInlineDollar(source, start)).toEqual({
      end,
      content: source.slice(start + 1, end - 1),
    });
  });

  it('scans long whitespace and grouped text in linear time', () => {
    const content =
      '1' +
      ',000'.repeat(10_000) +
      ' -' +
      ' '.repeat(50_000) +
      String.raw`\text{ some words }`.repeat(2_000);
    const start = cpuNow();
    expect(matchInlineDollar(`$${content}$`, 0)).toEqual({ end: content.length + 2, content });
    expect(cpuNow() - start).toBeLessThan(500);
  });
});
