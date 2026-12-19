import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { ScrollableMenuRows } from '../ScrollableMenu.css';
import { VerticalScrollFade } from '../verticalScrollFade.css';
import { ButtonFace } from './Button.css';
import { ControlFocus, textFieldInset } from './Fields.css';

const divider = `1px solid color-mix(in srgb, ${color.Surface.ContainerLine} 48%, transparent)`;
// Leave room for the preset rail and seven day cells, even at larger text sizes.
const stacked = '(inline-size < 26rem)';
const weekColumns = 'repeat(7, minmax(0, 1fr))';

export const Trigger = style({
  selectors: { '&[aria-invalid="true"]': { borderColor: color.Critical.Main } },
});
export const Input = style({
  inlineSize: '100%',
  maxInlineSize: '100%',
  textAlign: 'start',
  selectors: {
    '&:dir(rtl)': {
      position: 'relative',
      // Blink sets the native input's direction from its locale, not the form's dir.
      // eslint-disable-next-line no-restricted-syntax -- This rule is already the RTL mirror.
      textAlign: 'right',
    },
  },
});
// Keep the native segment order and picker; mirror their placement even with an LTR locale.
globalStyle(`${Input}:dir(rtl)::-webkit-datetime-edit`, {
  textAlign: 'inherit',
  // eslint-disable-next-line no-restricted-syntax -- Reserve space on the mirrored icon side.
  marginLeft: '1.25rem',
});
globalStyle(`${Input}:dir(rtl)::-webkit-calendar-picker-indicator`, {
  direction: 'rtl',
  position: 'absolute',
  insetInlineEnd: textFieldInset,
  insetBlockStart: '50%',
  transform: 'translateY(-50%)',
});
// WebKit centers its native date value by default, independently of the input's alignment.
globalStyle(`${Input}::-webkit-date-and-time-value`, { textAlign: 'inherit' });
const compactPopoverWidth = toRem(248);
export const Popover = style({
  selectors: { '&&': { inlineSize: compactPopoverWidth } },
  // Leave room for the heading between both 44px arrows at minimum Page Zoom.
  '@media': {
    '(pointer: coarse)': {
      selectors: { '&&': { inlineSize: `max(160px, ${compactPopoverWidth})` } },
    },
  },
});
export const WidePopover = style({
  // The viewport-clamped width replaces the shared picker panel's narrower cap.
  selectors: { '&&': { inlineSize: 'min(29rem, calc(100vi - 2rem))', maxInlineSize: 'none' } },
});
export const Panel = style([
  ScrollableMenuRows,
  { containerType: 'inline-size', borderRadius: 'inherit' },
]);
export const Body = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
});
export const BodyWithPresets = style({
  gridTemplateColumns: 'minmax(11.5rem, 13.5rem) auto',
  '@container': { [stacked]: { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const PresetRail = style({
  borderInlineEnd: divider,
  '@container': {
    [stacked]: { borderInlineEnd: 0, borderBlockEnd: divider },
  },
});
export const Presets = style([
  ScrollableMenuRows,
  VerticalScrollFade,
  {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    alignContent: 'start',
    gap: toRem(2),
    padding: toRem(8),
    maxBlockSize: 'min(16rem, 45dvb)',
    '@container': { [stacked]: { maxBlockSize: 'min(10rem, 30dvb)' } },
    // A short popup scrolls as a whole rather than trapping the wheel in the rail.
    '@media': { '(max-height: 24rem)': { maxBlockSize: 'none', overflowY: 'visible' } },
  },
]);
export const PresetRow = style([
  ControlFocus,
  {
    minBlockSize: toRem(28),
    padding: '6px 10px',
    border: 0,
    borderRadius: toRem(8),
    fontFamily: 'inherit',
    fontSize: toRem(12),
    textAlign: 'start',
    overflowWrap: 'break-word',
    lineHeight: 1.35,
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
globalStyle(`${CalendarHeader} > [aria-live]`, {
  // A long localized heading wraps rather than pushing an arrow out of the panel.
  '@media': {
    '(pointer: coarse)': { minInlineSize: 0, overflowWrap: 'anywhere', textAlign: 'center' },
  },
});
const monthButtonWidth = toRem(28);
export const MonthButton = style({ inlineSize: monthButtonWidth, flexShrink: 0, paddingInline: 0 });
globalStyle(`${MonthButton} > ${ButtonFace}`, {
  // Reserve the compact hover face without using text-button padding around the icon.
  '@media': { '(pointer: coarse)': { inlineSize: monthButtonWidth, paddingInline: 0 } },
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

// The native input remains the focus target and form control; only its idle text is replaced.
export const FooterInput = style({ position: 'relative' });
export const Readout = style({
  position: 'absolute',
  insetInline: toRem(10),
  insetBlockStart: '50%',
  transform: 'translateY(-50%)',
  fontSize: toRem(13),
  whiteSpace: 'nowrap',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  pointerEvents: 'none',
});
const readoutVisible = `${FooterInput}:has(> ${Readout}):not(:focus-within) ${Input}`;
globalStyle(readoutVisible, { '@media': { '(forced-colors: none)': { color: 'transparent' } } });
// Register separately so a browser that only implements one pseudo-element still hides it.
for (const nativeText of ['::-webkit-datetime-edit', '::-webkit-date-and-time-value']) {
  globalStyle(`${readoutVisible}${nativeText}`, {
    '@media': { '(forced-colors: none)': { opacity: 0 } },
  });
}
globalStyle(Readout, { '@media': { '(forced-colors: active)': { display: 'none' } } });
globalStyle(`${FooterInput}:focus-within > ${Readout}`, { visibility: 'hidden' });
globalStyle(`${FooterInput}:has(input[type="datetime-local"]) > ${Readout}`, {
  insetInlineEnd: toRem(32),
});
export const NoNativePicker = style({});
globalStyle(`${Input}${NoNativePicker}::-webkit-calendar-picker-indicator`, { display: 'none' });
globalStyle(`${Input}${NoNativePicker}:dir(rtl)::-webkit-datetime-edit`, { marginInline: 0 });

// Let the shared PopOut clamp against the keyboard's visual viewport, not the layout viewport.
export const TimeViewport = style({
  contain: 'layout',
  selectors: {
    '&&': {
      insetBlockStart: 'var(--app-viewport-offset-top, 0px)',
      insetBlockEnd: 'auto',
      blockSize: 'var(--app-height, 100%)',
    },
  },
});

export const TimePopover = style({
  selectors: {
    '&&': {
      inlineSize: '19rem',
      maxHeight:
        'calc(var(--app-height, 100dvh) - var(--app-inset-top, env(safe-area-inset-top, 0px)) - env(safe-area-inset-bottom, 0px) - 1.5rem)',
    },
  },
});
export const TimeInput = style({ fontVariantNumeric: 'tabular-nums' });
globalStyle(`${TimeInput} input`, {
  '@media': { '(pointer: coarse)': { fontSize: 'max(16px, 1em)' } },
});
