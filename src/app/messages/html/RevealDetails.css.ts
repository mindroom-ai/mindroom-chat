import { createVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const textInset = '1.55em';
const decorationAxis = '0.6em';
const guideWidth = config.borderWidth.B300;
const rowPadding = createVar();
const compactPadding = toRem(7);
const touchTarget = `max(44px, ${toRem(44)})`;

// Empty pseudo-elements keep both decorations out of the message selection and clipboard.
const decoration = { content: '""', position: 'absolute', pointerEvents: 'none' } as const;

export const Disclosure = style({});
globalStyle(`${Disclosure} + ${Disclosure}`, { marginBlockStart: toRem(2) });

// Leave a summary-less disclosure's built-in label and marker to the browser.
const summary = `${Disclosure} > summary:first-of-type`;
globalStyle(summary, {
  vars: { [rowPadding]: compactPadding },
  position: 'relative',
  display: 'block',
  listStyle: 'none',
  cursor: 'pointer',
  paddingBlock: rowPadding,
  paddingInlineStart: textInset,
  borderRadius: config.radii.R300,
  fontWeight: config.fontWeight.W500,
  '@media': {
    '(pointer: coarse)': {
      minBlockSize: touchTarget,
      vars: { [rowPadding]: `max(${compactPadding}, calc((${touchTarget} - 1lh) / 2))` },
    },
  },
});
globalStyle(`${summary}::-webkit-details-marker`, { display: 'none' });
globalStyle(`${summary}:focus-visible`, {
  outline: `2px solid ${color.Primary.Main}`,
  outlineOffset: '-2px',
});

const chevronSize = '0.47em';
globalStyle(`${summary}::before`, {
  ...decoration,
  boxSizing: 'border-box',
  inlineSize: chevronSize,
  blockSize: chevronSize,
  insetInlineStart: `calc(${decorationAxis} - ${chevronSize} / 2)`,
  insetBlockStart: `calc(${rowPadding} + (1lh - ${chevronSize}) / 2)`,
  borderBlockStart: `1.5px solid ${color.SurfaceVariant.OnContainer}`,
  borderInlineEnd: `1.5px solid ${color.SurfaceVariant.OnContainer}`,
  transform: 'rotate(45deg)',
  '@media': { '(prefers-reduced-motion: no-preference)': { transition: 'transform 150ms ease' } },
});
globalStyle(`${summary}:dir(rtl)::before`, { transform: 'rotate(-45deg)' });
globalStyle(`${Disclosure}[open] > summary:first-of-type::before`, { transform: 'rotate(135deg)' });
globalStyle(`${Disclosure}[open] > summary:first-of-type:dir(rtl)::before`, {
  transform: 'rotate(-135deg)',
});

export const Body = style({
  display: 'flow-root',
  position: 'relative',
  marginBlock: `${toRem(1)} ${toRem(7)}`,
  paddingInlineStart: textInset,
  '::before': {
    ...decoration,
    insetBlock: 0,
    insetInlineStart: `calc(${decorationAxis} - ${guideWidth} / 2)`,
    inlineSize: guideWidth,
    backgroundColor: color.SurfaceVariant.ContainerLine,
  },
});
