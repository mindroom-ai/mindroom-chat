import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { ScrollableMenuRows } from '../ScrollableMenu.css';
import { touchInlineReach } from './Button.css';
import { ControlFocus } from './Fields.css';

const divider = `1px solid color-mix(in srgb, ${color.Surface.ContainerLine} 48%, transparent)`;
// Leave room for the preset rail and seven day cells, even at larger text sizes.
const stacked = '(inline-size < 25rem)';
const weekColumns = 'repeat(7, minmax(0, 1fr))';

export const Trigger = style({
  selectors: { '&[aria-invalid="true"]': { borderColor: color.Critical.Main } },
});
export const Input = style({ inlineSize: '100%', maxInlineSize: '100%' });
export const Popover = style({ selectors: { '&&': { inlineSize: toRem(248) } } });
export const WidePopover = style({ selectors: { '&&': { inlineSize: '26rem' } } });
export const Panel = style([
  ScrollableMenuRows,
  { containerType: 'inline-size', borderRadius: 'inherit' },
]);
export const Body = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
});
export const BodyWithPresets = style({
  gridTemplateColumns: 'minmax(9.5rem, 11rem) auto',
  '@container': { [stacked]: { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const Presets = style({
  display: 'grid',
  alignContent: 'start',
  gap: toRem(2),
  padding: toRem(8),
  borderInlineEnd: divider,
  '@container': {
    [stacked]: { borderInlineEnd: 0, borderBlockEnd: divider },
  },
});
export const PresetRow = style([
  ControlFocus,
  {
    minBlockSize: toRem(28),
    padding: '5px 8px',
    border: 0,
    borderRadius: toRem(8),
    fontFamily: 'inherit',
    fontSize: toRem(12),
    textAlign: 'start',
    overflowWrap: 'anywhere',
    backgroundColor: 'transparent',
    color: color.Surface.OnContainer,
    cursor: 'pointer',
    selectors: {
      '&:hover': { backgroundColor: color.Surface.ContainerHover },
      '&[data-selected]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
  },
]);
export const Calendar = style({ minInlineSize: 0, padding: toRem(10) });
export const CalendarHeader = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: toRem(4),
  marginBlockEnd: toRem(6),
  fontSize: toRem(13),
  fontWeight: config.fontWeight.W600,
});
export const MonthButton = style({
  inlineSize: toRem(28),
  flexShrink: 0,
  paddingInline: 0,
  vars: { [touchInlineReach]: toRem(8) },
});
export const Weekdays = style({
  display: 'grid',
  gridTemplateColumns: weekColumns,
  gap: toRem(2),
  marginBlockEnd: toRem(4),
  textAlign: 'center',
  fontSize: toRem(11),
  fontWeight: config.fontWeight.W500,
  color: `color-mix(in srgb, ${color.Surface.OnContainer} 56%, transparent)`,
});
export const Days = style({
  display: 'grid',
  gridTemplateColumns: weekColumns,
  justifyItems: 'center',
  gap: toRem(2),
});
export const Day = style([
  ControlFocus,
  {
    inlineSize: toRem(30),
    maxInlineSize: '100%',
    blockSize: toRem(30),
    borderRadius: toRem(8),
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: color.Surface.OnContainer,
    fontFamily: 'inherit',
    fontSize: toRem(12),
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    selectors: {
      '&[data-outside-month]:where(:not(:disabled))': {
        color: `color-mix(in srgb, ${color.Surface.OnContainer} 65%, transparent)`,
      },
      '&[aria-current="date"]': {
        boxShadow: `inset 0 0 0 1px ${color.Primary.Main}`,
        color: color.Primary.Main,
        fontWeight: config.fontWeight.W600,
      },
      '&:not(:disabled):not([aria-pressed="true"]):hover': {
        backgroundColor: color.Surface.ContainerHover,
      },
      '&[aria-pressed="true"]': {
        backgroundColor: color.Primary.Main,
        color: color.Primary.OnMain,
        fontWeight: config.fontWeight.W600,
      },
      '&:disabled': { opacity: 0.25, cursor: 'not-allowed' },
    },
    '@media': {
      '(forced-colors: active)': {
        selectors: {
          '&[data-outside-month]:where(:not(:disabled))': { border: '1px dashed ButtonBorder' },
          '&[aria-current="date"]': { border: '1px solid Highlight' },
          '&[aria-pressed="true"]': { border: '1px solid ButtonText' },
        },
      },
    },
  },
]);
export const Footer = style({
  display: 'grid',
  gap: toRem(8),
  padding: toRem(10),
  borderBlockStart: divider,
  backgroundColor: `color-mix(in srgb, ${color.Background.Container} 45%, transparent)`,
});
