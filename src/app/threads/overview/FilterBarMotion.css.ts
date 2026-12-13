import { createVar, fallbackVar, globalStyle, keyframes } from '@vanilla-extract/css';
import { motion } from '../../ui/styles/Motion.css';
import { transition } from '../../ui/styles/transition';

const REDUCED = '(prefers-reduced-motion: reduce)';
const delay = createVar();
const travel = createVar();
const arrowY = createVar();
const glyph = (name?: string) => `svg[data-icon-motion${name ? `="${name}"` : ''}]`;
export const glyphSelector = glyph();
globalStyle(glyphSelector, { overflow: 'visible' });
globalStyle('[data-icon-gesture="select"]', { vars: { [delay]: '90ms' } });

const animate = (
  name: string,
  frames: string,
  {
    part = '',
    ms = 480,
    lag = 0,
    origin,
    vars,
  }: {
    part?: string;
    ms?: number;
    lag?: number;
    origin?: string;
    vars?: Record<string, string>;
  } = {}
) =>
  globalStyle(`[data-icon-gesture] ${glyph(name)}${part}`, {
    animation: `${frames} ${ms}ms ${motion.easing.Standard} calc(${fallbackVar(delay, '0ms')} + ${lag}ms)`,
    // Descendants use viewBox coordinates; root SVGs use their CSS layout box.
    ...(part && { transformBox: 'view-box' }),
    ...(origin && { transformOrigin: origin }),
    ...(vars && { vars }),
    '@media': { [REDUCED]: { animation: 'none' } },
  });

const fan = keyframes({
  '38%': { transform: `translateY(${travel})`, opacity: 1 },
  '67%': { transform: `translateY(calc(${travel} * -0.17))` },
});
['-2.6px', '-0.4px', '2.2px'].forEach((offset, index) =>
  animate('group', fan, {
    part: ` > g > path:nth-child(${index + 1})`,
    ms: 520,
    vars: { [travel]: offset },
  })
);

const rise = keyframes({
  '40%': { transform: 'translateY(-2.4px) scaleY(1.06)', opacity: 1 },
  '72%': { transform: 'translateY(0.4px)' },
});
[0, 65, 130].forEach((lag, index) =>
  animate('columns', rise, {
    part: ` > g > rect:nth-child(${index + 1})`,
    origin: '12px 12px',
    ms: 440,
    lag,
  })
);

animate(
  'user',
  keyframes({
    '35%': { transform: 'translateY(-1.7px) rotate(-9deg)' },
    '65%': { transform: 'translateY(0.5px) rotate(6deg)' },
  }),
  { part: ' > path:nth-child(1)', origin: '12px 7px' }
);
animate('user', keyframes({ '52%': { transform: 'translateY(0.65px)' } }), {
  part: ' > path:nth-child(2)',
});

// Individual translate composes with the expanded icon's rotation.
globalStyle(glyph('chevron'), {
  '@media': {
    '(prefers-reduced-motion: no-preference)': {
      transition: transition(['transform'], motion.duration.Slow),
    },
  },
});
globalStyle(`[aria-expanded="true"] ${glyph('chevron')}`, { transform: 'rotate(180deg)' });
animate(
  'chevron',
  keyframes({
    '35%': { translate: '0 2px' },
    '67%': { translate: '0 -0.5px' },
  }),
  { ms: 440 }
);
animate(
  'clock',
  keyframes({
    '42%': { transform: 'rotate(22deg)' },
    '70%': { transform: 'rotate(-5deg)' },
  }),
  { part: ' > path:nth-child(2)', origin: '12px 12px' }
);

const sortArrow = keyframes({
  '40%': { transform: `translateY(${arrowY})` },
  '70%': { transform: `translateY(calc(${arrowY} * -0.2))` },
});
globalStyle(glyph('sort'), { vars: { [arrowY]: '2.2px' } });
globalStyle(`[data-icon-gesture="sort-asc"] ${glyph('sort')}`, { vars: { [arrowY]: '-2.2px' } });
animate('sort', sortArrow, { part: ' > path:nth-child(n + 4)' });
const bars = keyframes({
  '35%': { transform: 'scaleX(0.82)' },
  '65%': { transform: 'scaleX(1.04)' },
});
for (const [index, lag] of [0, 34, 68].entries()) {
  const part = ` > path:nth-child(${index + 1})`;
  animate('sort', bars, { part, origin: '4px 12px', ms: 480 - lag, lag });
  animate('list', bars, { part, origin: '9px 12px', ms: 480 - lag, lag });
}

animate(
  'search',
  keyframes({
    '35%': { transform: 'rotate(-14deg) scale(1.08)' },
    '65%': { transform: 'rotate(7deg)' },
  }),
  { origin: '42% 42%' }
);
animate(
  'lock',
  keyframes({
    '36%': { transform: 'translateY(-2.2px)' },
    '68%': { transform: 'translateY(0.35px)' },
  }),
  { part: ' > path:nth-child(3)' }
);
const wiggle = keyframes({
  '34%': { transform: 'rotate(-4deg)' },
  '63%': { transform: 'rotate(3deg)' },
});
animate('lock', wiggle, { part: ' > path:nth-child(-n + 2)', origin: '12px 16px' });
animate('robot', wiggle, { origin: '50% 54%' });
animate('star', wiggle);
animate(
  'filter',
  keyframes({
    '26%': { transform: 'rotate(-11deg) translateY(-1px)' },
    '52%': { transform: 'rotate(9deg) translateY(0.8px)' },
    '74%': { transform: 'rotate(-4deg)' },
  }),
  { origin: '50% 42%' }
);

animate('messages', keyframes({ '38%': { transform: 'translate(1.2px, -1.2px)' } }), {
  part: ' > g > path:nth-child(1)',
});
animate('messages', keyframes({ '38%': { transform: 'translate(-1px, 1px)' } }), {
  part: ' > g > path:nth-child(2)',
});
const bounce = keyframes({
  '36%': { transform: 'scale(0.87)' },
  '66%': { transform: 'scale(1.1)' },
});
animate('clear', bounce);
animate('cleanup', bounce);
