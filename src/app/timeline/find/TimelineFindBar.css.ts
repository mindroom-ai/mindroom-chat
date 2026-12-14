import { createContainer, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { controlsTopInset } from '../../ui/styles/RoomOverlay.css';

// Folds supplies the theme's semantic color tokens.
globalStyle('::highlight(mindroom-find)', {
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
});
globalStyle('::highlight(mindroom-find-active)', {
  backgroundColor: color.Primary.Main,
  color: color.Primary.OnMain,
});
globalStyle('[data-find-active-row="true"]', {
  backgroundColor: `color-mix(in srgb, ${color.Warning.Container} 35%, transparent)`,
});

const narrow = '(max-width: 34rem)';
const minFieldWidth = toRem(88);
// The desktop actions use three size-100 icons in size-300 buttons.
const actionWidth = `calc(${config.size.X100} + 2 * ${config.space.S100})`;
const actionsWidth = `calc(3 * ${actionWidth} + 2 * ${config.space.S100} + ${config.space.S200} + ${config.borderWidth.B300})`;
const barWidth = createContainer();
// At enlarged text sizes, give the live status its own line before it crowds the controls.
const stackedStatus = `${barWidth} (inline-size < 15rem)`;

export const Bar = style({
  position: 'absolute',
  insetBlockStart: `calc(${controlsTopInset} + ${config.space.S300})`,
  insetInlineEnd: config.space.S300,
  zIndex: 7,
  boxSizing: 'border-box',
  inlineSize: 'max-content',
  maxInlineSize: `min(${toRem(560)}, calc(100% - 2 * ${config.space.S300}))`,
  borderRadius: toRem(22),
  padding: config.space.S200,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: config.space.S200,
  '@media': {
    [narrow]: {
      containerName: barWidth,
      containerType: 'inline-size',
      insetInline: config.space.S200,
      inlineSize: 'auto',
      maxInlineSize: 'none',
      flexDirection: 'column',
      alignItems: 'stretch',
      gap: config.space.S100,
      padding: toRem(6),
    },
  },
});

export const PrimaryRow = style({
  display: 'flex',
  alignItems: 'center',
  flex: '1 1 auto',
  minInlineSize: 0,
  gap: config.space.S200,
  '@media': { [narrow]: { gap: config.space.S100 } },
  '@container': { [stackedStatus]: { flexWrap: 'wrap' } },
});

export const LoadOlder = style({ '@media': { [narrow]: { alignSelf: 'end' } } });

export const Field = style({
  flex: '1 1 auto',
  inlineSize: toRem(168),
  minInlineSize: minFieldWidth,
  '@media': { [narrow]: { flex: '1 1 0%', inlineSize: 'auto' } },
  '@container': { [stackedStatus]: { minInlineSize: 0 } },
});

export const Input = style({
  selectors: { '&&&': { borderRadius: config.radii.Pill } },
  '@media': { '(pointer: fine)': { selectors: { '&&': { minBlockSize: toRem(30) } } } },
});
globalStyle(`${Input} > input`, { flex: '1 1 0%', minInlineSize: 0 });

export const Status = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  flexShrink: 0,
  minInlineSize: 0,
  // Keep the controls visible when an unusually long status hits the pane's width cap.
  maxInlineSize: `calc(100% - ${minFieldWidth} - ${actionsWidth} - 2 * ${config.space.S200})`,
  '@media': { [narrow]: { flexShrink: 1, maxInlineSize: '34%' } },
  '@container': {
    [stackedStatus]: {
      order: 1,
      maxInlineSize: '100%',
      selectors: { '&:not(:empty)': { flexBasis: '100%' } },
    },
  },
});

export const Counter = style({ overflow: 'hidden', textOverflow: 'ellipsis' });

export const Actions = style({
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  borderInlineStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  paddingInlineStart: config.space.S200,
  '@media': { [narrow]: { gap: toRem(2), paddingInlineStart: config.space.S100 } },
});
