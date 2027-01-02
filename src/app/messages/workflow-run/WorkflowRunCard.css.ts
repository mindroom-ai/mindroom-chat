import { globalStyle, keyframes, style, styleVariants } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { textFieldInset } from '../../ui/kit/Fields.css';
import { corner } from '../../ui/styles/corners';
import * as disclosure from '../../ui/styles/MessageDisclosure.css';

const { space, radii, borderWidth, fontWeight } = config;
const coarse = '(pointer: coarse)';
const nonCoarse = 'not (pointer: coarse)';
const reducedMotion = '(prefers-reduced-motion: reduce)';
const forcedColors = '(forced-colors: active)';
const hairline = `${borderWidth.B300} solid color-mix(in srgb, ${color.Surface.ContainerLine} 75%, ${color.Surface.Container})`;
const innerCardRadius = `calc(${corner.card} - ${borderWidth.B300})`;
const small = toRem(11.5);
// Keep small, muted text readable even on lower-contrast tinted palettes.
const mutedInk = `color-mix(in srgb, ${color.Surface.OnContainer} 70%, CanvasText)`;
const muted = { color: mutedInk, opacity: config.opacity.P300 };

export const Surface = style({
  boxSizing: 'border-box',
  inlineSize: '100%',
  minInlineSize: 0,
  maxInlineSize: toRem(540),
  border: hairline,
  borderRadius: corner.card,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  overflow: 'hidden',
});
export const Card = style([
  Surface,
  { display: 'grid', gap: space.S200, paddingBlock: toRem(10), paddingInline: space.S300 },
]);
export const Row = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  minInlineSize: 0,
  gap: space.S200,
});
const wrappingText = { minInlineSize: 0, overflowWrap: 'anywhere' } as const;
const ellipsis = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } as const;
const headerRow = { display: 'flex', alignItems: 'center', minInlineSize: 0, gap: space.S200 };
export const LiveHeader = style({
  ...headerRow,
  alignItems: 'flex-start',
  justifyContent: 'space-between',
});
export const LiveIdentity = style({ ...headerRow, flex: 1, flexWrap: 'wrap', rowGap: space.S100 });
export const LiveHeadline = style({ ...headerRow, maxInlineSize: '100%' });
export const Title = style({
  ...wrappingText,
  fontSize: toRem(13),
  fontWeight: fontWeight.W600,
});

export const Pill = style({
  ...ellipsis,
  display: 'inline-block',
  maxInlineSize: '100%',
  minInlineSize: 0,
  boxSizing: 'border-box',
  verticalAlign: 'middle',
  paddingInline: space.S200,
  paddingBlock: toRem(2),
  borderRadius: radii.Pill,
  fontSize: config.fontSize.T200,
  lineHeight: config.lineHeight.T200,
  backgroundColor: color.Surface.Container,
  border: `${borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  color: color.Surface.OnContainer,
  flexShrink: 1,
});
export const Slug = style([Pill, { fontFamily: 'var(--font-mono)', fontSize: toRem(10.5) }]);

const tone = style([
  Pill,
  { border: 'none', fontSize: toRem(11), fontWeight: fontWeight.W600, flexShrink: 0 },
]);
const neutral = {
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
};
const critical = { backgroundColor: color.Critical.Container, color: color.Critical.OnContainer };
const warning = { backgroundColor: color.Warning.Container, color: color.Warning.OnContainer };
const finishedTones = {
  completed: { backgroundColor: color.Success.Container, color: color.Success.OnContainer },
  failed: critical,
  cancelled: neutral,
  interrupted: warning,
};
export const StatusPill = styleVariants(
  {
    ...finishedTones,
    starting: neutral,
    running: { backgroundColor: color.Primary.Container, color: color.Primary.OnContainer },
    waiting: warning,
  },
  (colors) => [tone, colors]
);
const glyph = style({
  inlineSize: toRem(20),
  blockSize: toRem(20),
  borderRadius: radii.Pill,
  display: 'inline-grid',
  placeItems: 'center',
  flex: 'none',
  fontSize: toRem(11),
  fontWeight: fontWeight.W700,
  lineHeight: 1,
});
export const StatusGlyph = styleVariants(finishedTones, (colors) => [glyph, colors]);

export const PhasesDetails = style({ minInlineSize: 0 });
export const PhasesSummary = style([
  DefaultReset,
  {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.S100,
    fontSize: small,
    fontWeight: fontWeight.W500,
    color: `color-mix(in srgb, ${mutedInk} calc(${config.opacity.P300} * 100%), ${color.Surface.Container})`,
    marginInlineStart: toRem(-6),
    padding: `${toRem(2)} ${toRem(6)}`,
    borderRadius: radii.R300,
    listStyle: 'none',
    cursor: 'pointer',
    selectors: {
      '&:hover, &:focus-visible': {
        backgroundColor: color.Surface.ContainerHover,
        color: color.Surface.OnContainer,
      },
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}` },
    },
  },
]);
globalStyle(`${PhasesSummary}::-webkit-details-marker`, { display: 'none' });
export const PhasesChevron = style({
  flex: 'none',
  transform: 'rotate(-90deg)',
  transition: 'transform 120ms ease',
  selectors: {
    '&:dir(rtl)': { transform: 'rotate(90deg)' },
    [`${PhasesDetails}[open] > summary &`]: { transform: 'rotate(0deg)' },
  },
  '@media': { [reducedMotion]: { transition: 'none' } },
});
export const Phases = style([
  Row,
  { gap: space.S100, margin: 0, marginBlockStart: space.S100, padding: 0, listStyle: 'none' },
]);
export const SummaryText = style(wrappingText);
export const ClampedSummaryText = style([
  SummaryText,
  { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' },
]);
const strip = style({
  ...headerRow,
  paddingBlock: toRem(6),
  paddingInline: toRem(9),
  borderRadius: radii.R300,
  borderInlineStart: `${toRem(2.5)} solid`,
  color: color.Surface.OnContainer,
});
const LIVE_TONE = { active: color.Primary, waiting: color.Warning };
export const LiveStatus = styleVariants(LIVE_TONE, ({ Main, Container }) => [
  strip,
  {
    borderInlineStartColor: Main,
    backgroundColor: `color-mix(in srgb, ${Container} 45%, ${color.Surface.Container})`,
  },
]);
const dot = style({
  flex: 'none',
  inlineSize: toRem(6),
  blockSize: toRem(6),
  borderRadius: radii.Pill,
});
const pulse = keyframes({ '50%': { opacity: 0.35 } });
export const Pulse = style({
  animation: `${pulse} 1.6s infinite`,
  '@media': { [reducedMotion]: { animation: 'none' } },
});
const liveDot = style([dot, { inlineSize: toRem(7), blockSize: toRem(7) }]);
export const LiveStatusDot = styleVariants(LIVE_TONE, ({ Main }) => [
  liveDot,
  { backgroundColor: Main },
]);
export const Progress = style({
  display: 'flex',
  blockSize: toRem(3),
  borderRadius: radii.Pill,
  overflow: 'hidden',
  // Keep a visible track without dropping any fill below 3:1 contrast across palettes.
  backgroundColor: `color-mix(in srgb, ${color.Surface.ContainerLine} 50%, ${color.Surface.Container})`,
  '@media': {
    [forcedColors]: {
      forcedColorAdjust: 'none',
      backgroundColor: 'Canvas',
      outline: `${borderWidth.B300} solid CanvasText`,
    },
  },
});
export const ProgressSegment = styleVariants(
  {
    completed: color.Success.Main,
    failed: color.Critical.Main,
    running: color.Primary.Main,
    waiting: color.Warning.Main,
  },
  (backgroundColor) => ({
    backgroundColor,
    '@media': { [forcedColors]: { backgroundColor: 'Highlight' } },
  })
);
export const ErrorLine = style({
  paddingInline: space.S200,
  paddingBlock: space.S100,
  borderRadius: radii.R300,
  ...critical,
  overflowWrap: 'anywhere',
});
// Folds sizes its input to one character. Reserve the native default of 20 columns before wrapping.
export const FreeTextInput = style({
  flex: `1 1 calc(20ch + 2 * ${textFieldInset})`,
  minInlineSize: 0,
});

// Expanded shelves contain real message rows whose hover actions must not be clipped.
export const Shelf = style([Surface, { overflow: 'visible' }]);
export const ShelfItem = style({
  overflow: 'visible',
  selectors: { '& + &': { borderBlockStart: hairline } },
});
export const Nested = style({ minInlineSize: 0, maxInlineSize: '100%' });
export const ReceiptHeader = style({
  display: 'flex',
  alignItems: 'center',
  minInlineSize: 0,
  position: 'relative',
  isolation: 'isolate',
  '@media': { [coarse]: { alignItems: 'stretch' } },
});
const compactAction = {
  blockSize: 'auto',
  minBlockSize: toRem(26),
  paddingBlock: toRem(2),
  paddingInline: toRem(9),
  borderRadius: radii.R300,
  borderWidth: borderWidth.B300,
  borderStyle: 'solid' as const,
  borderColor: 'color-mix(in srgb, currentColor 24%, transparent)',
};
const receiptEndGutter = space.S200;
const clipBeforeGutter = `calc(100% - ${receiptEndGutter})`;
export const GraphAction = style({
  flexShrink: 0,
  maxInlineSize: '100%',
  selectors: {
    [`${ReceiptHeader} > &`]: { maxInlineSize: '50%', marginInlineEnd: receiptEndGutter },
  },
  '@media': {
    [nonCoarse]: {
      selectors: { '&&': { ...compactAction, whiteSpace: 'normal', overflowWrap: 'anywhere' } },
    },
  },
});
const receiptWithGraph = `${ReceiptHeader}:has(> ${GraphAction})`;
export const Toggle = style([
  disclosure.Header,
  {
    flex: 1,
    minInlineSize: 0,
    selectors: {
      // Keep full-header paint behind both buttons.
      '&::before': {
        content: '""',
        position: 'absolute',
        inset: 0,
        zIndex: -1,
        borderRadius: 'inherit',
        pointerEvents: 'none',
      },
      // Outrank the shared header in any CSS order so only ::before paints hover and focus.
      [`${ReceiptHeader} > &:hover`]: { background: 'transparent' },
      '&:hover::before': { background: disclosure.HeaderHoverBackground },
      [`${ReceiptHeader} > &:focus-visible`]: { outline: 'none' },
      '&:focus-visible::before': {
        outline: `2px solid ${color.Primary.Main}`,
        outlineOffset: '-2px',
      },
      [`${Surface} > ${ReceiptHeader} > &`]: {
        borderStartStartRadius: innerCardRadius,
        borderStartEndRadius: innerCardRadius,
      },
      [`${Surface} > ${ReceiptHeader} > &[aria-expanded="false"], ${ShelfItem}:last-child &[aria-expanded="false"]`]:
        {
          borderEndStartRadius: innerCardRadius,
          borderEndEndRadius: innerCardRadius,
        },
    },
    '@media': {
      [coarse]: {
        selectors: {
          // A narrow box attracts adjusted Graph taps in Chromium, so clip a row-wide box instead.
          [`${receiptWithGraph} > &::after`]: {
            content: '""',
            position: 'absolute',
            inset: 0,
            clipPath: `inset(0 0 0 ${clipBeforeGutter})`,
          },
          [`html[dir="rtl"] ${receiptWithGraph} > &::after`]: {
            clipPath: `inset(0 ${clipBeforeGutter} 0 0)`,
          },
        },
      },
      [nonCoarse]: {
        // Let clicks above and below the compact Graph button fall through to the toggle.
        selectors: { [`${receiptWithGraph} > &::before`]: { pointerEvents: 'auto' } },
      },
    },
  },
]);
export const ShelfToggle = style([
  disclosure.Header,
  {
    flex: 1,
    minInlineSize: 0,
    paddingBlock: toRem(9),
    borderRadius: innerCardRadius,
    overflow: 'hidden',
    selectors: {
      '&[aria-expanded="true"]': { borderEndStartRadius: 0, borderEndEndRadius: 0 },
    },
  },
]);
export const HeaderText = style({ flex: 1, minInlineSize: 0 });
export const ReceiptTitle = style({
  ...ellipsis,
  display: 'block',
  fontSize: toRem(12.5),
  fontWeight: fontWeight.W600,
});
const mutedNumbers = {
  fontSize: small,
  fontWeight: fontWeight.W400,
  fontVariantNumeric: 'tabular-nums',
};
const mutedText = { ...mutedNumbers, ...muted, display: 'block' };
export const Subtitle = style({ ...ellipsis, ...mutedText });
const toneText = (main: string) => ({
  color: `color-mix(in srgb, ${main} 90%, ${color.Surface.OnContainer})`,
  fontWeight: fontWeight.W500,
  opacity: 1,
});
export const CriticalText = style(toneText(color.Critical.Main));
export const InterruptedText = style(toneText(color.Warning.Main));
export const ShelfTop = style({ ...headerRow, flexWrap: 'wrap', gap: `${toRem(2)} ${toRem(6)}` });
export const ShelfCount = style({
  ...wrappingText,
  fontSize: toRem(13),
  fontWeight: fontWeight.W600,
  fontVariantNumeric: 'tabular-nums',
});
export const ShelfSender = style({ ...headerRow, alignItems: 'baseline', gap: toRem(6) });
export const ShelfText = style({
  ...mutedText,
  ...wrappingText,
  whiteSpace: 'normal',
});
export const Body = style({
  display: 'grid',
  minInlineSize: 0,
  gap: space.S200,
  paddingInlineStart: toRem(40),
  paddingInlineEnd: space.S300,
  paddingBlock: `${space.S100} ${space.S200}`,
});
export const ShelfBody = style({ borderBlockStart: hairline });
export const DotRow = style({ ...headerRow, flex: 'none', maxInlineSize: '100%', gap: toRem(3) });
export const MoreDots = style([
  Pill,
  {
    fontSize: toRem(10),
    fontVariantNumeric: 'tabular-nums',
    lineHeight: 1.2,
    paddingInline: toRem(4),
    paddingBlock: 0,
  },
]);
export const FinishedDot = styleVariants({
  completed: [dot, { backgroundColor: color.Success.Main }],
  failed: [dot, { backgroundColor: color.Critical.Main }],
  interrupted: [dot, { backgroundColor: color.Warning.Main }],
  cancelled: [dot, { backgroundColor: color.SurfaceVariant.OnContainer }],
});

export const CardFooter = style([Row, { justifyContent: 'space-between' }]);
export const Metrics = style([Row, { ...mutedNumbers, gap: space.S100 }]);
export const Metric = style({
  display: 'inline-flex',
  alignItems: 'baseline',
  gap: space.S100,
  ...wrappingText,
});
export const Muted = style(muted);
// WebKit can retarget a tap on the disabled Stop button to a nearby Graph button.
export const Actions = style([
  Row,
  {
    marginInlineStart: 'auto',
    gap: space.S100,
    '@media': { [coarse]: { gap: `max(${space.S100}, 12px)` } },
  },
]);
export const ActionButton = style({
  minInlineSize: 0,
  maxInlineSize: '100%',
  selectors: { '&&': { whiteSpace: 'normal', overflowWrap: 'anywhere' } },
  '@media': {
    [nonCoarse]: { selectors: { [`${Actions} &&`]: compactAction } },
  },
});
export const ActionError = style({ flexBasis: '100%', overflowWrap: 'anywhere' });
