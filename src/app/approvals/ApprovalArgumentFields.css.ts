import { createContainer, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchTarget } from '../ui/styles/touchTarget';
import { ACTION_TOUCH_ROW_GAP, actionTouchBlockReach } from './approvalTouchSpacing';

const argumentsArea = createContainer();
const narrow = `${argumentsArea} (inline-size < ${toRem(360)})`;

// Argument rows sit inside an approval or tool surface, which owns the glass.
export const Fields = style({
  display: 'grid',
  gridTemplateColumns: `minmax(${toRem(56)}, max-content) minmax(0, 1fr)`,
  columnGap: config.space.S300,
  rowGap: config.space.S100,
  margin: 0,
  minWidth: 0,
  fontSize: toRem(13),
  lineHeight: 1.5,
  '@container': {
    [narrow]: {
      gridTemplateColumns: 'minmax(0, 1fr)',
      rowGap: 0,
      selectors: {
        'dd > &': {
          borderInlineStart: `1px solid ${color.SurfaceVariant.ContainerLine}`,
          paddingInlineStart: config.space.S100,
        },
      },
    },
  },
});

export const Key = style({
  fontFamily: 'var(--font-mono)',
  fontSize: toRem(12),
  lineHeight: toRem(20),
  opacity: config.opacity.P400,
  overflowWrap: 'anywhere',
  // Give a command or code block the full grid width with its label on the preceding line.
  selectors: { [`${Fields}[data-wide-code] > &:has(+ dd > pre)`]: { gridColumn: '1 / -1' } },
  '@container': { [narrow]: { selectors: { 'dd + &': { marginBlockStart: config.space.S200 } } } },
});

export const Value = style({
  margin: 0,
  minWidth: 0,
  whiteSpace: 'pre-line',
  overflowWrap: 'anywhere',
  selectors: { [`${Fields}[data-wide-code] > &:has(> pre)`]: { gridColumn: '1 / -1' } },
});

export const Literal = style({ whiteSpace: 'pre-wrap' });

export const Clamped = style({
  display: '-webkit-box',
  WebkitLineClamp: 3,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
});

export const Scalar = style({
  fontFamily: 'var(--font-mono)',
  fontSize: toRem(12.5),
});

export const Code = style({
  borderRadius: config.radii.R300,
  paddingBlock: config.space.S100,
  paddingInline: config.space.S200,
  margin: 0,
  backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.ContainerActive} 45%, transparent)`,
  fontFamily: 'var(--font-mono)',
  fontSize: toRem(12.5),
  lineHeight: 1.5,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});

// In narrow lists (Activity) the label wraps and the button grows with it.
export const Toggle = style([
  {
    flex: '0 0 auto',
    marginInlineEnd: 'auto',
    selectors: {
      '&&': {
        height: 'auto',
        minBlockSize: toRem(32),
        paddingBlock: toRem(6),
        textAlign: 'start',
      },
    },
    '@media': {
      // The 1px border resolves to the same width at different pixel ratios.
      '(pointer: coarse)': { selectors: { '&&': { borderWidth: config.borderWidth.B300 } } },
    },
  },
  touchTarget('22px', '', { blockReach: actionTouchBlockReach(config.borderWidth.B300) }),
]);

export const Count = style({
  opacity: config.opacity.P400,
  fontWeight: config.fontWeight.W400,
});

export const Arguments = style({
  // Measure the allotted row, not the fields that also render on their own in previews.
  containerName: argumentsArea,
  containerType: 'inline-size',
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  columnGap: 12,
  rowGap: 8,
  minWidth: 0,
  '@media': { '(pointer: coarse)': { rowGap: ACTION_TOUCH_ROW_GAP } },
});

const fullRow = { flex: '1 1 100%', minWidth: 0 };
globalStyle(`${Arguments} > :is(.${Fields}, .${Code}, p)`, fullRow);

export const Expanded = style({
  ...fullRow,
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
});
