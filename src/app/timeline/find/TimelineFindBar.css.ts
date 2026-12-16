import { createContainer, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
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

const findPane = createContainer();
const tightPane = `${findPane} (inline-size < 26rem)`;
// Give the live status its own row when the pane is tight, including at enlarged page zoom.
const stackedStatus = `${findPane} (inline-size < 22rem)`;

export const Anchor = style({
  position: 'absolute',
  insetBlockStart: `calc(${controlsTopInset} + ${config.space.S300})`,
  insetInline: config.space.S300,
  zIndex: 7,
  pointerEvents: 'none',
  containerName: findPane,
  containerType: 'inline-size',
  '@media': { '(max-width: 34rem)': { insetInline: config.space.S200 } },
});

export const Bar = style({
  boxSizing: 'border-box',
  pointerEvents: 'auto',
  marginInlineStart: 'auto',
  inlineSize: 'max-content',
  maxInlineSize: `min(${toRem(560)}, 100%)`,
  borderRadius: `calc(${corner.field} + ${config.space.S200})`,
  padding: config.space.S200,
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'flex-end',
  gap: config.space.S200,
  '@container': {
    [tightPane]: {
      inlineSize: 'auto',
      maxInlineSize: 'none',
      flexDirection: 'column',
      alignItems: 'stretch',
      gap: config.space.S100,
      padding: toRem(6),
      borderRadius: corner.panel,
    },
  },
});

export const PrimaryRow = style({
  display: 'grid',
  // Size the field and actions first so long status text takes only the remaining space.
  gridTemplateColumns: 'minmax(0, max-content) minmax(0, 1fr) max-content',
  alignItems: 'center',
  flex: '1 1 auto',
  minInlineSize: 0,
  gap: config.space.S200,
  '@container': {
    [tightPane]: { display: 'flex', gap: config.space.S100 },
    [stackedStatus]: { flexWrap: 'wrap' },
  },
});

export const LoadOlder = style({ '@container': { [tightPane]: { alignSelf: 'end' } } });

export const Field = style({
  inlineSize: toRem(168),
  maxInlineSize: '100%',
  '@container': {
    [tightPane]: {
      flex: '1 1 0%',
      inlineSize: 'auto',
      minInlineSize: toRem(88),
      maxInlineSize: 'none',
    },
    [stackedStatus]: { minInlineSize: 0 },
  },
});

export const Input = style({
  '@media': { '(pointer: fine)': { selectors: { '&&': { minBlockSize: toRem(30) } } } },
});
globalStyle(`${Input} > input`, { flex: '1 1 0%', minInlineSize: 0 });

export const Status = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
  minInlineSize: 0,
  overflow: 'hidden',
  '@container': {
    // Leave room for the editable input as well as its search icon and clear button.
    [tightPane]: { maxInlineSize: toRem(112) },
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
  '@container': { [tightPane]: { gap: toRem(2), paddingInlineStart: config.space.S100 } },
});
