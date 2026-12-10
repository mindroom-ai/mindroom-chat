import { describe, expect, it } from 'vitest';
import { matchInlineDollar } from './inlineDollarMath';

describe('inline dollar math boundaries', () => {
  it.each([
    ['**$٥** vs **$١٠**', 2],
    ['٥$x$', 1],
    ['$x$٥', 0],
    ['𝟙$x$', 2],
    ['$x$𝟙', 0],
    ['x$x$', 1],
    ['1$x$', 1],
    ['$$x$', 0],
    ['$$x$', 1],
    ['\\$x$', 1],
    ['$\tx$', 0],
    ['$\u00a0x$', 0],
    ['$', 0],
    ['$x$', -1],
    ['$x$', 3],
    ['x$x$', 0],
  ])('rejects an invalid opener in %j at %i', (source, start) => {
    expect(matchInlineDollar(source, start)).toBeNull();
  });

  it.each([
    '$x$y + z$',
    '$x$2 + z$',
    '$x$$ + z$',
    '$x\v$ + z$',
    '$x\u00a0$',
    '$x\ny$',
    '$x\ry$',
    '$x\\\ny$',
    '$x\\\ry$',
    '$x`y$',
    '$x\\\\`y$',
    '$x\\$',
  ])('does not search past an invalid closer or boundary in %j', (source) => {
    expect(matchInlineDollar(source, 0)).toBeNull();
  });

  it.each([
    ['\\\\$x$', 2, 'x'],
    ['$x\\$+y$', 0, 'x\\$+y'],
    ['$x\\$$', 0, 'x\\$'],
    ['$x\\\\$', 0, 'x\\\\'],
    ['$x\\`y$', 0, 'x\\`y'],
    ['é$x\u00a0+y$β', 1, 'x\u00a0+y'],
  ])('keeps matched content verbatim in %j', (source, start, content) => {
    expect(matchInlineDollar(source, start)).toEqual({ end: start + content.length + 2, content });
  });

  it('scans and checks closing boundaries only inside the exclusive limit', () => {
    expect(matchInlineDollar('[$x$a', 1, 1)).toBeNull();
    expect(matchInlineDollar('[$x$a', 1, 3)).toBeNull();
    expect(matchInlineDollar('[$x$a', 1, 4)).toEqual({ end: 4, content: 'x' });
    expect(matchInlineDollar('[$x$a', 1)).toBeNull();
    expect(matchInlineDollar('$x$$', 0, 3)).toEqual({ end: 3, content: 'x' });
    expect(matchInlineDollar('$x$', 0, 99)).toEqual({ end: 3, content: 'x' });
  });
});

describe('inline dollar math currency veto', () => {
  it('only looks for a formatted currency suffix inside the exclusive limit', () => {
    const source = '$5 — **CA$/unit**';
    const end = source.indexOf('/');
    expect(matchInlineDollar(source, 0, end + 1)).toEqual({ end, content: '5 — **CA' });
    expect(matchInlineDollar(source, 0, end + 2)).toBeNull();

    const bracketed = '$5 (**CA$**)';
    const afterDollar = bracketed.indexOf('$', 1) + 1;
    expect(matchInlineDollar(bracketed, 0, afterDollar + 2)).toEqual({
      end: afterDollar,
      content: '5 (**CA',
    });
    expect(matchInlineDollar(bracketed, 0, afterDollar + 3)).toBeNull();
  });

  it('only recognizes prose after the complete regional currency marker inside the limit', () => {
    const source = '$5 (**US$** equivalent)';
    const end = source.indexOf('$', 1) + 1;
    expect(matchInlineDollar(source, 0, end + 2)).toEqual({ end, content: '5 (**US' });
    expect(matchInlineDollar(source, 0, end + 3)).toBeNull();
  });

  it('only reads a bare regional currency suffix inside the exclusive limit', () => {
    const iso = '$5 in USD$]';
    const isoEnd = iso.indexOf('$', 1) + 1;
    expect(matchInlineDollar(iso, 0, isoEnd)).toBeNull();
    expect(matchInlineDollar(iso, 0, isoEnd + 1)).toEqual({ end: isoEnd, content: '5 in USD' });

    const regional = '$5 (all in US$)';
    const regionEnd = regional.indexOf('$', 1) + 1;
    expect(matchInlineDollar(regional, 0, regionEnd)).toEqual({
      end: regionEnd,
      content: '5 (all in US',
    });
    expect(matchInlineDollar(regional, 0, regionEnd + 1)).toBeNull();
  });

  it.each(['***', '___', '**', '__', '~~'])(
    'lets Markdown close a %s-formatted price',
    (marker) => {
      expect(matchInlineDollar(`${marker}$2${marker}$`, marker.length)).toBeNull();
      expect(matchInlineDollar(`${marker}$2${marker} [+3]/$`, marker.length)).toBeNull();
      expect(matchInlineDollar(`${marker}$2/month${marker} (US$/month)`, marker.length)).toBeNull();
      expect(matchInlineDollar(`${marker}$2/unit${marker} +$)`, marker.length)).toBeNull();
    }
  );

  it.each([
    ['Rates: $5–10 per seat (all prices in US$).', 7],
    ['Rates: $5-10 per seat (all prices in US$).', 7],
    ['**Was $10, now $5** — USD$ per seat.', 15],
    ['***$10** foo*$', 3],
    ['\\****$5** foo$', 5],
    ['**$5/month usd** then xy$', 2],
    ['**$5-10 DoLLaRs** then xy$', 2],
  ])('leaves a formatted price before %j as currency', (source, start) => {
    expect(matchInlineDollar(source, start)).toBeNull();
  });

  it.each([
    '$5–10 per item$',
    '$5 in USD$.',
    '$5 (all in USD$)',
    '$5 in USD$ per seat',
    '$5 (a (b) in US$)',
    '$5 (a \\) in US$)',
    '$5 [a in CA$]',
    '$1234$',
    '$1,000.00$',
    '$1.000,00$',
    '$.99$',
    '$.50$',
    '$5 usd$',
    '$19.99/mo-2$',
    '$5 bucks$',
    '$5-10$',
    '$5-10/mo$',
    '$5-10/MO (US$/mo)',
    '$5-10/user (US$/user)',
    '$5-10/seat (**CA$/seat**)',
    '$5– 1.000,00$',
    '$5-\u00a010$',
    '$5-$10$',
    '$5 - \\$10$',
    '$12 per/$',
    '$12 ($/unit)',
    '$12 [$/unit]',
    '$12 {$/unit}',
    '$10 [__CA$/unit__]',
    '$10 (~~USD$~~)',
    '$5, **$/unit**',
    '$12\\\\/$',
    '$5/$',
    '$5+$10$',
    '$12.50 on `$HOME/app` and $4.00.',
    '$5 — CA$/unit',
    '$5 - CA$/unit',
    '$5:CA$/unit',
    '$5 to **$/unit**',
    '$5 on ($/unit)',
    '$5 on items/$',
    '$5 per item (**CA$**)',
    '$5 per item (US$)',
    '$5–10 (US$ equivalent).',
    '$5–10 (**US$** equivalent).',
    '$5 (USD$, approx).',
    '$5 (CA$ per seat).',
    '$5 (R$/unit)',
    '$5 — **A$/unit**',
    '$5 (C$)',
    '$5 ($)',
    '$5 [$]',
    '$5 {$}',
  ])('leaves %j as currency', (source) => {
    expect(matchInlineDollar(source, 0)).toBeNull();
  });

  it.each([
    ['*Compute $2* (3+4)=14$.*', 9, '2* (3+4)=14'],
    ['*Evaluate $2* (x+1)$.*', 10, '2* (x+1)'],
    ['*$2* (x+1)$*', 1, '2* (x+1)'],
    ['The ratio is $.5/x$.', 13, '.5/x'],
    ['$5/x$', 0, '5/x'],
    ['$0.5/x$', 0, '0.5/x'],
    ['$.50/x$', 0, '.50/x'],
    ['$.5$', 0, '.5'],
    ['($2 + CA$)', 1, '2 + CA'],
    ['$2 + AR$ square units', 0, '2 + AR'],
    ['$5 (all in USD$]', 0, '5 (all in USD'],
    ['$1/n$', 0, '1/n'],
    ['$5-10=-5$', 0, '5-10=-5'],
    ['$2 + CA$', 0, '2 + CA'],
    ['$5 (a) in US$)', 0, '5 (a) in US'],
    ['$5 \\(all in USD$)', 0, '5 \\(all in USD'],
    ['****$5** foo$', 4, '5** foo'],
    ['\\*****$5** foo$', 6, '5** foo'],
    ['**Label $5** foo$', 8, '5** foo'],
    ['**$5 USDT** foo$', 2, '5 USDT** foo'],
    ['*$2*(x+1)$*', 1, '2*(x+1)'],
    ['*Compute $2*(3+4)=14$.*', 9, '2*(3+4)=14'],
    ['_Binary: $1011_{2}$._', 9, '1011_{2}'],
    ['_$2_{n}$_', 1, '2_{n}'],
    ['$x$²', 0, 'x'],
    ['The rate is $2 + AB$/s.', 12, '2 + AB'],
    ['$2 + BONUS$/s', 0, '2 + BONUS'],
    ['$2 + AUSD$/s', 0, '2 + AUSD'],
    ['$2 + xUS$/s', 0, '2 + xUS'],
    ['$5:C$/s', 0, '5:C'],
    ['$5 (**AB$** dollars)', 0, '5 (**AB'],
    ['$5 (**US$**] equivalent)', 0, '5 (**US'],
    ['$5 (C$ equivalent)', 0, '5 (C'],
    ['*$2*3$*', 1, '2*3'],
    ['*$2**3$*', 1, '2**3'],
    ['**$2* (3)$**', 2, '2* (3)'],
    ['***$5*2$***', 3, '5*2'],
    ['$1 - 2 = -1$', 0, '1 - 2 = -1'],
    ['$1 + 2 = 3$', 0, '1 + 2 = 3'],
    ['$0 < x < 1$', 0, '0 < x < 1'],
    ['$100\\text{ USD}$', 0, '100\\text{ USD}'],
    ['$2\\sin(x)$', 0, '2\\sin(x)'],
    ['$2x\\, dx + dy = 0$', 0, '2x\\, dx + dy = 0'],
    ['$2y dx + 3x dy = 0$', 0, '2y dx + 3x dy = 0'],
    ['$5-10/x$', 0, '5-10/x'],
    ['$5-10/hr (x+1)$', 0, '5-10/hr (x+1)'],
    ['$5-10/hr (x + 1)\\, \\times 3$', 0, '5-10/hr (x + 1)\\, \\times 3'],
    ['$5 + \\(x$', 0, '5 + \\(x'],
    ['$5 + \\[x$', 0, '5 + \\[x'],
    ['$2*x$', 0, '2*x'],
    ['$2_n$', 0, '2_n'],
    ['$2(a + b)$', 0, '2(a + b)'],
    ['$2(ab + bc + ca)$', 0, '2(ab + bc + ca)'],
    ['$2 sin(x) + ab_i + cd^2$', 0, '2 sin(x) + ab_i + cd^2'],
    ['$2 \\int_0^1 x dx$', 0, '2 \\int_0^1 x dx'],
    ['$2 \\int_0^1 x\\, dx$', 0, '2 \\int_0^1 x\\, dx'],
    ['$2 \\int x\\, dx = x^2 + C$', 0, '2 \\int x\\, dx = x^2 + C'],
    ['$2 \\int x dx = x^2 + C$', 0, '2 \\int x dx = x^2 + C'],
    ['$2 \\times xy$', 0, '2 \\times xy'],
    ['$2 xy \\times 3$', 0, '2 xy \\times 3'],
    ['$2 \\sin x = 1$', 0, '2 \\sin x = 1'],
    ['$2 xy + {\\pi}$', 0, '2 xy + {\\pi}'],
    ['$2 \\oint_C x dx$', 0, '2 \\oint_C x dx'],
    ['$2 e^x dx$', 0, '2 e^x dx'],
    ['$2 x^2 dx$', 0, '2 x^2 dx'],
    ['$2 e^{-x} dx$', 0, '2 e^{-x} dx'],
    ['$2 e^{x\\, + 1} dx$', 0, '2 e^{x\\, + 1} dx'],
    ['$2 x_i dx$', 0, '2 x_i dx'],
    ['$2 \\text{{sample words} and more}$', 0, '2 \\text{{sample words} and more}'],
    ['$2 \\alpha + x$', 0, '2 \\alpha + x'],
    ['$2\\/$', 0, '2\\/'],
    ['*$2 * (3)$*', 1, '2 * (3)'],
    ['(**foo**), $5**$', 11, '5**'],
    ['**foo** $5**$', 8, '5**'],
    ['foo_bar $5_$', 8, '5_'],
    ['$10^6$/s', 0, '10^6'],
    ['$2 + 2$/unit', 0, '2 + 2'],
    ['$5 + C$/s', 0, '5 + C'],
    ['$2x$/s', 0, '2x'],
    ['$5 - C$/s', 0, '5 - C'],
    ['$5 [$/', 0, '5 ['],
    ['$5 [CA$)', 0, '5 [CA'],
    ['$5 (****CA$/unit', 0, '5 (****CA'],
    ['$5 \\(CA$/unit', 0, '5 \\(CA'],
    ['$2x [$', 0, '2x ['],
    ['$2x {$', 0, '2x {'],
    ['$5 — **CA$', 0, '5 — **CA'],
    ['$2y \\, dx + 3x \\, dy = 0$', 0, '2y \\, dx + 3x \\, dy = 0'],
    ['$2 x^2\\, dx$', 0, '2 x^2\\, dx'],
    ['$2 e^{x + 1} dx$', 0, '2 e^{x + 1} dx'],
    ['$2x \\in ]0,\\,1[$', 0, '2x \\in ]0,\\,1['],
    ['$1/2$', 0, '1/2'],
    ['$2x/y$', 0, '2x/y'],
    ['$2 ~$', 0, '2 ~'],
    ['$.99x^2$', 0, '.99x^2'],
  ])('keeps numeric-leading math in %j', (source, start, content) => {
    expect(matchInlineDollar(source, start)).toEqual({ end: start + content.length + 2, content });
  });
});
