import { createVar, fallbackVar, style, type StyleRule } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { menuItemRadius } from '../ui/glass/Surface.css';
import { Segment, Segments } from '../ui/styles/Segmented.css';
import { MIN_TARGET, touchTarget } from '../ui/styles/touchTarget';

const muted = { color: color.SurfaceVariant.OnContainer };
const hairline = `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`;
const column: StyleRule = { display: 'flex', flexDirection: 'column' };
const centeredRow = (gap: string): StyleRule => ({ display: 'flex', alignItems: 'center', gap });
const wrapText = { minInlineSize: 0, overflowWrap: 'anywhere' } as const;
const coarse = '(pointer: coarse)';

export const Panel = style([
  column,
  {
    inlineSize: toRem(424),
    maxInlineSize: `calc(100vw - ${toRem(24)})`,
    // Only scroll the whole panel if the header and a usable body cannot both fit.
    overflowY: 'auto',
    overscrollBehaviorY: 'contain',
  },
]);

export const Scroll = style({
  minBlockSize: toRem(72),
  overflowY: 'auto',
  paddingInline: config.space.S300,
  paddingBlockEnd: config.space.S200,
  '@media': {
    // In a tiny touch viewport, let swipes use the full panel instead of a sliver under the field.
    [`${coarse} and (max-height: 14rem)`]: { flexShrink: 0, overflow: 'visible' },
  },
});

export const Controls = style({
  flexShrink: 0,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
});

export const RuntimeRow = style([
  centeredRow(config.space.S200),
  { paddingBlock: config.space.S100, fontSize: config.fontSize.T200 },
]);
export const RuntimeLabel = style([muted, wrapText]);

export const StatusRow = style([
  centeredRow(config.space.S200),
  muted,
  wrapText,
  { padding: config.space.S200, fontSize: config.fontSize.T200 },
]);

export const Error = style([
  column,
  wrapText,
  {
    gap: config.space.S100,
    padding: config.space.S200,
    color: color.Critical.OnContainer,
    backgroundColor: color.Critical.Container,
    borderRadius: config.radii.R300,
    fontSize: config.fontSize.T200,
  },
]);
export const ErrorActions = style({ display: 'flex', justifyContent: 'flex-end' });

// Rows, not the composite with virtual focus, carry the highlight.
export const Results = style({ outline: 'none' });
export const Current = style({
  marginBlockStart: config.space.S100,
  marginBlockEnd: config.space.S400,
});
export const Row = style([centeredRow(config.space.S100), { scrollMarginBlock: toRem(2) }]);
export const MainCell = style({ flex: '1 1 auto', minInlineSize: 0 });
export const EffortCell = style({ flex: '0 0 auto', maxInlineSize: '34%' });

export const Option = style({
  selectors: {
    '&&': {
      inlineSize: '100%',
      minBlockSize: toRem(52),
      blockSize: 'auto',
      gap: config.space.S300,
      paddingBlock: config.space.S200,
      paddingInline: config.space.S200,
      textAlign: 'start',
      whiteSpace: 'normal',
    },
    '&&[aria-disabled=true]': { opacity: config.opacity.Disabled, cursor: 'default' },
    [`${Results}:focus-visible &&[data-active=true], ${Panel}:has(input[role=searchbox]:focus-visible) ${Results} &&[data-active=true]`]:
      {
        backgroundColor: color.Surface.ContainerHover,
      },
  },
  '@media': {
    [coarse]: { selectors: { '&&': { minBlockSize: `max(${toRem(52)}, ${MIN_TARGET})` } } },
  },
});

export const OptionText = style([column, wrapText, { flex: '1 1 auto', gap: toRem(2) }]);
export const Featured = style({});
export const OptionTitle = style({
  fontSize: config.fontSize.T300,
  fontWeight: config.fontWeight.W500,
  lineHeight: 1.25,
  selectors: {
    [`${Featured} &`]: { fontSize: config.fontSize.T400, fontWeight: config.fontWeight.W600 },
  },
});
export const OptionDetail = style([muted, { fontSize: config.fontSize.T200, lineHeight: 1.3 }]);

export const OptionIcon = style({
  flexShrink: 0,
  display: 'inline-grid',
  placeItems: 'center',
  inlineSize: toRem(32),
  blockSize: toRem(32),
  borderRadius: menuItemRadius,
  color: color.Primary.Main,
  backgroundColor: 'color-mix(in srgb, currentColor 9%, transparent)',
  selectors: {
    [`${Featured} &`]: { inlineSize: toRem(38), blockSize: toRem(38) },
    '&[data-provider*="anthropic" i]': { color: color.Warning.Main },
    '&[data-provider*="google" i], &[data-provider*="gemini" i]': { color: color.Secondary.Main },
  },
});
export const DefaultIcon = style([muted, { flexShrink: 0 }]);
export const IconImage = style({
  display: 'block',
  objectFit: 'contain',
  borderRadius: config.radii.R300,
});

export const Check = style({ flexShrink: 0, color: color.Primary.Main });
export const CurrentMark = style([
  centeredRow(config.space.S100),
  wrapText,
  {
    flex: '0 0 auto',
    maxInlineSize: '35%',
    color: color.Primary.Main,
    fontSize: config.fontSize.T200,
    fontWeight: config.fontWeight.W500,
  },
]);

export const SectionHeading = style([
  centeredRow(config.space.S200),
  muted,
  {
    paddingInline: config.space.S200,
    paddingBlock: config.space.S100,
    fontSize: config.fontSize.T200,
    fontWeight: config.fontWeight.W500,
    '::after': { content: '', borderBlockStart: hairline, flex: 1 },
  },
]);
export const GroupHeader = style([
  centeredRow(config.space.S200),
  muted,
  {
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    paddingInline: config.space.S200,
    paddingBlockStart: config.space.S200,
  },
]);
export const GroupTitle = style([
  wrapText,
  {
    fontSize: config.fontSize.O400,
    lineHeight: toRem(16),
    fontWeight: config.fontWeight.W500,
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
  },
]);

export const EffortAction = style([
  muted,
  wrapText,
  {
    selectors: {
      '&&': {
        blockSize: 'auto',
        minBlockSize: toRem(36),
        fontSize: config.fontSize.T200,
        fontWeight: config.fontWeight.W400,
        lineHeight: 1.3,
        paddingInline: config.space.S100,
        whiteSpace: 'normal',
        gap: toRem(2),
      },
    },
    '@media': {
      [coarse]: { selectors: { '&&': { minBlockSize: MIN_TARGET, minInlineSize: MIN_TARGET } } },
    },
  },
]);

export const Mirrored = style({
  flexShrink: 0,
  selectors: { '[dir=rtl] &': { transform: 'scaleX(-1)' } },
});
export const EffortHeading = style([
  centeredRow(config.space.S200),
  {
    flexShrink: 0,
    padding: config.space.S200,
    marginInline: config.space.S100,
    borderBlockEnd: hairline,
  },
]);
export const Back = style({
  flexShrink: 0,
  '@media': { [coarse]: { minBlockSize: MIN_TARGET, minInlineSize: MIN_TARGET } },
});

export const EffortSegments = style([
  Segments,
  {
    display: 'flex',
    flexWrap: 'wrap',
    gap: toRem(2),
    padding: config.space.S100,
    backgroundColor: `color-mix(in srgb, ${color.Surface.OnContainer} 6%, transparent)`,
  },
]);
export const EffortSegment = style([
  Segment,
  wrapText,
  {
    selectors: {
      '&&': {
        flex: '1 1 0',
        flexDirection: 'column',
        justifyContent: 'center',
        minInlineSize: toRem(34),
        minBlockSize: toRem(50),
        blockSize: 'auto',
        gap: config.space.S100,
        whiteSpace: 'normal',
        paddingBlock: config.space.S100,
        paddingInline: toRem(2),
        fontSize: config.fontSize.T200,
        lineHeight: 1.2,
      },
      '&&[aria-pressed=true]': {
        backgroundColor: color.Surface.Container,
        color: color.Primary.Main,
        boxShadow: `0 1px 3px color-mix(in srgb, ${color.Surface.OnContainer} 16%, transparent)`,
      },
      '&&[aria-disabled=true]': { opacity: config.opacity.Disabled, cursor: 'default' },
    },
    '@media': {
      [coarse]: {
        selectors: {
          '&&': { minInlineSize: MIN_TARGET, minBlockSize: `max(${toRem(50)}, ${MIN_TARGET})` },
        },
      },
    },
  },
]);

export const EffortLevels = style([column, { paddingBlock: config.space.S200, gap: toRem(2) }]);
export const EffortLevel = style({
  selectors: {
    '&&': {
      blockSize: 'auto',
      minBlockSize: `max(${toRem(44)}, ${MIN_TARGET})`,
      gap: config.space.S300,
      paddingBlock: config.space.S100,
      paddingInline: config.space.S300,
      textAlign: 'start',
      whiteSpace: 'normal',
    },
    '&&[aria-disabled=true]': { opacity: config.opacity.Disabled, cursor: 'default' },
  },
});
export const EffortLabel = style([wrapText, { flex: '1 1 auto' }]);
export const EffortDefault = style([muted, wrapText, { fontSize: config.fontSize.T200 }]);

export const UsageFooter = style([
  centeredRow(config.space.S200),
  {
    justifyContent: 'flex-end',
    flexWrap: 'wrap',
    paddingBlockStart: config.space.S100,
    borderBlockStart: hairline,
    fontSize: config.fontSize.T200,
  },
]);
export const UsageUpdated = style([muted, wrapText, { marginInlineEnd: 'auto' }]);
export const UsageActions = style({
  display: 'flex',
  gap: config.space.S100,
  maxInlineSize: '100%',
});
export const UsageLink = style([
  wrapText,
  { selectors: { '&&': { whiteSpace: 'normal', lineHeight: 1.25 } } },
]);

export const Empty = style([
  muted,
  {
    padding: config.space.S400,
    textAlign: 'center',
    fontSize: config.fontSize.T300,
  },
]);

const triggerSize = toRem(32);
export const modelTriggerReach = createVar();

// The button at the start of the composer: the model's logo beside the buttons
// after it, the same 32 px square, 44 px tall and 40 px wide to a finger (4 px gap + 1 px
// divider + 4 px gap = 9 px to the next button, so 4 px stays on its side of the hairline).
export const Trigger = style([
  touchTarget(fallbackVar(modelTriggerReach, '4px')),
  {
    flexShrink: 0,
    minInlineSize: triggerSize,
    blockSize: triggerSize,
    selectors: {
      // With a level, its bars follow the logo and the button grows to hold them.
      '&[data-effort="true"]': { gap: toRem(4), paddingInline: toRem(6) },
    },
    '@media': {
      '(forced-colors: none)': {
        selectors: {
          '&&[aria-expanded=true]': { backgroundColor: color.SurfaceVariant.ContainerActive },
        },
      },
    },
  },
]);

// The hairline between the model button and the composer's other buttons.
export const TriggerDivider = style({
  flexShrink: 0,
  width: config.borderWidth.B300,
  height: toRem(20),
  backgroundColor: color.SurfaceVariant.ContainerLine,
});

// Keep the model button name and grouped provider prefixes available to assistive technology.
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
