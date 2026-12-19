import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const reducedMotion = '(prefers-reduced-motion: reduce)';
const ease = 'cubic-bezier(.2, .8, .2, 1)';

const accentLine = `color-mix(in srgb, ${color.Primary.Main} 55%, transparent)`;
const answeredLine = `color-mix(in srgb, ${color.Success.Main} 45%, ${color.SurfaceVariant.ContainerLine})`;

/** An agent's question in its reply: a small card that folds to the chosen option. */
export const Card = style({
  display: 'flex',
  flexDirection: 'column',
  boxSizing: 'border-box',
  width: 'fit-content',
  minWidth: 0,
  maxWidth: `min(100%, ${toRem(520)})`,
  marginBlock: config.space.S100,
  paddingBlock: toRem(10),
  paddingInline: toRem(12),
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: toRem(12),
  backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 60%, transparent)`,
  color: color.SurfaceVariant.OnContainer,
  overflowWrap: 'anywhere',
  transition: 'border-color .3s, background-color .3s',
  selectors: {
    '&[data-question-card="answered"]': {
      borderColor: answeredLine,
      backgroundColor: 'transparent',
    },
  },
});

export const Top = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: toRem(9),
  minWidth: 0,
});

const pulse = keyframes({ '50%': { opacity: 0.3 } });
const pop = keyframes({ from: { opacity: 0, transform: 'scale(.4)' } });

/** Left of the question: a pulsing dot while it waits, a check once answered. */
export const Mark = style({
  display: 'grid',
  placeItems: 'center',
  flexShrink: 0,
  width: toRem(16),
  height: toRem(16),
  // Centers the mark on the question's first line.
  marginBlockStart: toRem(3),
  borderRadius: '50%',
  selectors: {
    '&::before': {
      content: '""',
      width: toRem(7),
      height: toRem(7),
      borderRadius: '50%',
      backgroundColor: color.SurfaceVariant.ContainerLine,
    },
  },
});

export const MarkWaiting = style({
  selectors: {
    '&::before': {
      backgroundColor: color.Warning.Main,
      animation: `${pulse} 1.6s infinite`,
    },
  },
  '@media': { [reducedMotion]: { selectors: { '&::before': { animation: 'none' } } } },
});

export const MarkAnswered = style({
  backgroundColor: color.Success.Main,
  color: color.Success.OnMain,
  selectors: { '&::before': { display: 'none' } },
});

/** The check of an answer that arrived while the card was shown. */
export const MarkPop = style({
  animation: `${pop} .35s .1s ${ease} both`,
  '@media': { [reducedMotion]: { animation: 'none' } },
});

export const Question = style({
  minWidth: 0,
  fontWeight: config.fontWeight.W600,
  whiteSpace: 'pre-wrap',
  transition: 'color .3s',
});

export const QuestionAnswered = style({
  fontSize: toRem(13.5),
  fontWeight: config.fontWeight.W500,
  color: color.SurfaceVariant.OnContainer,
  opacity: config.opacity.P300,
});

export const Options = style({
  display: 'flex',
  flexDirection: 'column',
  marginBlockStart: toRem(7),
  marginBlockEnd: toRem(-3),
});

export const SuggestedOptions = style({
  flexDirection: 'row',
  flexWrap: 'wrap',
  columnGap: toRem(6),
});
const stacked = `${SuggestedOptions}[data-question-stacked]`;
const sideBySide = `${SuggestedOptions}:not([data-question-stacked])`;

/** The whole slot is clickable, including half of the spacing on either side of the pill. */
export const Option = style({
  display: 'block',
  boxSizing: 'border-box',
  width: '100%',
  margin: 0,
  padding: 0,
  border: 0,
  backgroundColor: 'transparent',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
  selectors: {
    '&:focus-visible': { outline: 'none' },
    '&:disabled': { cursor: 'default' },
    [`${SuggestedOptions} &`]: { width: 'max-content', maxWidth: '100%', flex: '1 1 auto' },
    [`${sideBySide} &`]: { display: 'grid' },
    [`${stacked} &`]: { flexBasis: '100%' },
  },
});

// Pass the inline row's stretch through to the face without filling the slot padding.
export const OptionSlot = style({
  display: 'block',
  paddingBlock: toRem(3),
  selectors: { [`${sideBySide} &`]: { display: 'grid' } },
});

export const optionPulse = keyframes({
  '0%': { transform: 'scale(1)' },
  '50%': { transform: 'scale(1.03)' },
  '100%': { transform: 'scale(1)' },
});
const optionGlow = keyframes({
  '50%': { boxShadow: `0 0 0 3px color-mix(in srgb, ${color.Primary.Main} 35%, transparent)` },
});
const questionPulse = '[data-question-pulse="true"]';
const pulseTiming = '260ms ease-out';

export const OptionChosen = style({
  selectors: { [`&${questionPulse}`]: { animation: `${optionPulse} ${pulseTiming}` } },
  '@media': { [reducedMotion]: { selectors: { [`&${questionPulse}`]: { animation: 'none' } } } },
});

export const Recommended = style({});

/** The pill with its emoji, label and, once chosen, who chose it. */
export const OptionFace = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(8),
  boxSizing: 'border-box',
  width: '100%',
  paddingBlock: toRem(6),
  paddingInline: toRem(10),
  border: `${config.borderWidth.B300} solid transparent`,
  borderRadius: toRem(8),
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  lineHeight: 1.4,
  transition: 'background-color .25s, border-color .25s, opacity .25s',
  selectors: {
    [`${Option}:hover:not(:disabled) &`]: { borderColor: accentLine },
    [`${Option}:focus-visible &`]: {
      borderColor: accentLine,
      outline: `${toRem(2)} solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
    },
    [`${Recommended} &`]: {
      display: 'grid',
      gridTemplateColumns: 'auto minmax(0, 1fr) auto',
      columnGap: toRem(8),
      rowGap: toRem(3),
      borderColor: 'transparent',
      backgroundColor: color.Primary.Main,
      color: color.Primary.OnMain,
    },
    [`${Recommended}:focus-visible &`]: { borderColor: color.Primary.OnMain },
    [`${stacked} &`]: { alignItems: 'start' },
    [`${stacked} ${Recommended} &`]: {
      gridTemplateColumns: 'auto minmax(0, 1fr)',
      borderColor: accentLine,
      backgroundColor: `color-mix(in srgb, ${color.Primary.Container} 45%, ${color.Surface.Container})`,
      color: color.Surface.OnContainer,
    },
    [`${OptionChosen} &`]: {
      borderColor: accentLine,
      backgroundColor: color.Primary.Container,
      color: color.Primary.OnContainer,
    },
    [`${OptionChosen}${questionPulse} &`]: { animation: `${optionGlow} ${pulseTiming}` },
  },
  '@media': {
    [reducedMotion]: {
      selectors: { [`${OptionChosen}${questionPulse} &`]: { animation: 'none' } },
    },
  },
});

export const touchOnly = '(pointer: coarse) and (not (any-pointer: fine))';
export const Keycap = style({
  paddingInline: toRem(4),
  borderRadius: toRem(4),
  fontWeight: config.fontWeight.W600,
  backgroundColor: 'color-mix(in srgb, currentColor 14%, transparent)',
  selectors: {
    [`${stacked} &`]: {
      flexShrink: 0,
      backgroundColor: 'color-mix(in srgb, currentColor 6%, transparent)',
      boxShadow: 'inset 0 0 0 1px color-mix(in srgb, currentColor 22%, transparent)',
    },
  },
  '@media': { [touchOnly]: { display: 'none' } },
});

const fadeIn = keyframes({ from: { opacity: 0 } });

/** Another option, shown again when the chosen one is clicked. */
export const OptionPeek = style({
  opacity: 0.45,
  animation: `${fadeIn} .2s both`,
  '@media': { [reducedMotion]: { animation: 'none' } },
});

export const Emoji = style({
  flexShrink: 0,
  width: toRem(20),
  textAlign: 'center',
  selectors: { [`${stacked} &`]: { lineHeight: config.lineHeight.T400 } },
});

export const OptionContent = style({
  display: 'contents',
  selectors: {
    [`${stacked} ${Recommended} &`]: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: `${toRem(3)} ${toRem(8)}`,
    },
  },
});

export const Label = style({
  flexGrow: 1,
  minWidth: 0,
  // Reserve room for long answers without pushing the hint off the line for short ones.
  selectors: {
    [`${stacked} ${Recommended} &`]: { flexBasis: 'min(100%, 20ch)', maxWidth: 'max-content' },
  },
});

export const Recommendation = style({
  display: 'contents',
  selectors: {
    [`${stacked} &`]: { display: 'inline-flex', alignItems: 'center', gap: toRem(5), minWidth: 0 },
  },
});

export const Chosen = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(4),
  flexShrink: 1,
  minWidth: 0,
  maxWidth: '50%',
  fontSize: toRem(12),
  fontWeight: config.fontWeight.W600,
});

/** A long answerer name ends in an ellipsis rather than squeezing the option's label. */
export const ChosenText = style({
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const Failed = style({ marginBlockStart: toRem(6), color: color.Critical.Main });

// The status the dot shows, for screen readers.
export const VisuallyHidden = style({
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
});

// Keep the localized marker in the accessible name even when hidden on compact rows.
const markerLine = {
  position: 'static',
  width: 'auto',
  height: 'auto',
  clip: 'auto',
  whiteSpace: 'normal',
} as const;
export const RecommendedMarker = style([
  VisuallyHidden,
  {
    gridColumn: '1 / -1',
    fontSize: toRem(11),
    selectors: {
      [`${Option}:enabled:not([aria-keyshortcuts]) &`]: markerLine,
      [`${stacked} &`]: {
        ...markerLine,
        color: color.Primary.OnContainer,
        fontWeight: config.fontWeight.W600,
      },
    },
    '@media': { [touchOnly]: markerLine },
  },
]);
