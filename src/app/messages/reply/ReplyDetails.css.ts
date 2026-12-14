import { globalStyle, style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const hairline = `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`;
export const Body = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S300,
  padding: `${config.space.S300} ${config.space.S400} ${config.space.S400}`,
  overflowWrap: 'anywhere',
  containerType: 'inline-size',
  '@media': { '(max-width: 420px)': { paddingInline: config.space.S300 } },
});

export const Lead = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  minWidth: 0,
});

export const Tile = style({
  flexShrink: 0,
  display: 'grid',
  placeItems: 'center',
  width: toRem(36),
  height: toRem(36),
  borderRadius: toRem(10),
  backgroundColor: color.SurfaceVariant.Container,
});

export const ModelName = style({
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
  flex: '1 1 auto',
});

const statusBase = style({
  flexShrink: 1,
  minInlineSize: 0,
  padding: `${toRem(1)} ${config.space.S200}`,
  borderRadius: config.radii.Pill,
  fontSize: toRem(12),
  fontWeight: config.fontWeight.W500,
  lineHeight: toRem(18),
});

export const Status = styleVariants({
  error: [
    statusBase,
    { backgroundColor: color.Critical.Container, color: color.Critical.OnContainer },
  ],
  cancelled: [
    statusBase,
    { backgroundColor: color.Warning.Container, color: color.Warning.OnContainer },
  ],
});

export const Metrics = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  gap: `${config.space.S200} ${config.space.S400}`,
  margin: 0,
});

// Intrinsic numeric widths decide when to wrap, rather than guessing at a locale's currency width.
export const Metric = style({ flex: '1 1 0', minInlineSize: 'min-content' });

export const MetricReading = style({ display: 'grid', margin: 0 });

export const Number = style({
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
  fontWeight: config.fontWeight.W600,
});

export const MetricValue = style([
  Number,
  { fontSize: 'clamp(1rem, 6.25cqi, 1.375rem)', lineHeight: 1.25 },
]);

export const Conversation = style({
  padding: config.space.S300,
  border: hairline,
  borderRadius: config.radii.R500,
  backgroundColor: `color-mix(in srgb, ${color.Background.Container} 52%, transparent)`,
});
globalStyle(`${Conversation} ${MetricValue}`, { fontSize: toRem(17) });

export const Separated = style({
  borderBlockStart: hairline,
  paddingBlockStart: config.space.S300,
});

// The chart's colors carry data, so high-contrast modes keep them instead of painting them over.
const keepDataColors = { forcedColorAdjust: 'none' } as const;

export const Bars = style({
  ...keepDataColors,
  position: 'relative',
  margin: 0,
  padding: 0,
  listStyle: 'none',
  display: 'flex',
  alignItems: 'flex-end',
  // A short thread's bars spread from edge to edge instead of bunching at the start.
  justifyContent: 'space-between',
  gap: 'clamp(1px, 0.85cqi, 3px)',
  height: toRem(32),
  borderBlockEnd: hairline,
  // Vertical drags still scroll the dialog; sideways ones move along the bars.
  touchAction: 'pan-y',
});

// Read by screen readers, kept off screen.
export const HiddenLabel = style({
  position: 'absolute',
  width: toRem(1),
  height: toRem(1),
  overflow: 'hidden',
  clip: 'rect(0 0 0 0)',
  whiteSpace: 'nowrap',
});

// A short thread's few bars stay bars instead of widening into blocks.
const barBase = style({
  flex: '1 1 0',
  minWidth: 0,
  maxWidth: toRem(32),
  borderStartStartRadius: toRem(3),
  borderStartEndRadius: toRem(3),
  borderEndStartRadius: toRem(1),
  borderEndEndRadius: toRem(1),
  selectors: {
    '&[data-pointed]': {
      outline: `${toRem(1.5)} solid ${color.Primary.Main}`,
      outlineOffset: toRem(1),
    },
  },
});

// Earlier replies make up the total so far; later ones show what came after.
export const Bar = styleVariants({
  earlier: [
    barBase,
    { backgroundColor: `color-mix(in srgb, ${color.Primary.Main} 35%, transparent)` },
  ],
  current: [barBase, { backgroundColor: color.Primary.Main }],
  later: [barBase, { backgroundColor: color.Primary.ContainerLine }],
});

// Keep the chart unit beside its readout, even when long strings wrap.
export const Caption = style({
  display: 'flex',
  justifyContent: 'space-between',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  gap: `${toRem(2)} ${config.space.S300}`,
  marginBlockEnd: toRem(4),
  fontSize: toRem(12),
  lineHeight: toRem(16),
  color: color.SurfaceVariant.OnContainer,
  fontVariantNumeric: 'tabular-nums',
});

export const ChartTitle = style({ fontWeight: config.fontWeight.W600 });

export const ChartReading = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: `${toRem(2)} ${config.space.S200}`,
});

export const Range = style({
  whiteSpace: 'nowrap',
});

export const Section = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(6),
});

export const SectionHeader = style({
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  gap: `${config.space.S100} ${config.space.S300}`,
});

export const ContextUsage = style({
  fontWeight: config.fontWeight.W600,
  fontVariantNumeric: 'tabular-nums',
});

export const Meter = style({
  ...keepDataColors,
  display: 'flex',
  height: toRem(7),
  borderRadius: config.radii.Pill,
  overflow: 'hidden',
  backgroundColor: color.SurfaceVariant.Container,
});

// Cache writes keep the colour of the new input they are part of; the rest takes the neutral
// buttons' colour, which every theme sets apart from its surfaces. A part whose split is unknown
// stripes the colours it may hold, so the conversation's mix of replies stays apart in the bar.
const stripes = (a: string, b: string) =>
  `repeating-linear-gradient(135deg, ${a} 0 ${toRem(2)}, ${b} ${toRem(2)} ${toRem(4)})`;
const partFills = {
  cacheRead: { backgroundColor: color.Success.Main },
  cacheWrite: { backgroundColor: color.Primary.Main },
  notCached: { backgroundColor: color.Secondary.Main },
  newInput: { backgroundImage: stripes(color.Primary.Main, color.Secondary.Main) },
  input: { backgroundImage: stripes(color.Success.Main, color.Primary.Main) },
  output: { backgroundColor: color.Warning.Main },
};

export const Segment = styleVariants(partFills, (fill) => ({
  height: '100%',
  flexShrink: 0,
  ...fill,
}));

export const Rows = style({
  display: 'grid',
  gap: toRem(2),
  margin: 0,
  padding: 0,
  listStyle: 'none',
});

export const PartRows = style([
  Rows,
  {
    gridTemplateColumns: 'auto minmax(0, 1fr) auto auto',
    columnGap: config.space.S200,
    '@container': { '(max-width: 14rem)': { gridTemplateColumns: 'auto minmax(0, 1fr) auto' } },
  },
]);

export const PartRow = style({
  display: 'grid',
  gridTemplateColumns: 'subgrid',
  gridColumn: '1 / -1',
  alignItems: 'baseline',
});
globalStyle(`${PartRow} > ${Number}`, { textAlign: 'end' });

export const PartShare = style({
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
  textAlign: 'end',
  '@container': { '(max-width: 14rem)': { gridColumn: '-2 / -1' } },
});

export const CostPart = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'baseline',
  gap: config.space.S200,
});
globalStyle(`${CostPart} dd`, { margin: 0 });

export const Swatch = styleVariants(partFills, (fill) => ({
  ...keepDataColors,
  width: toRem(8),
  height: toRem(8),
  alignSelf: 'center',
  borderRadius: toRem(2),
  flexShrink: 0,
  ...fill,
}));

export const Meta = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: `${toRem(4)} ${config.space.S400}`,
  fontVariantNumeric: 'tabular-nums',
});

export const MetaValue = style([
  Number,
  {
    color: color.Surface.OnContainer,
  },
]);

export const Summary = style({
  cursor: 'pointer',
  minBlockSize: toRem(26),
  alignContent: 'center',
  paddingBlock: config.space.S100,
  boxSizing: 'border-box',
  borderRadius: config.radii.R300,
  '@media': { '(pointer: coarse)': { minBlockSize: toRem(36) } },
  selectors: {
    '&:focus-visible': {
      outline: `${toRem(2)} solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
    },
  },
});

export const ContextSummary = style([Summary, ContextUsage]);

export const Disclosure = style({ borderBlockStart: hairline });
globalStyle(`${Disclosure} > div`, { marginBlockStart: config.space.S100 });

export const TechnicalRows = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  margin: `${config.space.S200} 0 0`,
});

// Identifiers are long, so each sits under its label instead of beside it.
export const Identifier = style({
  margin: `0 0 ${config.space.S200}`,
  fontFamily: 'var(--font-mono)',
  overflowWrap: 'anywhere',
});
