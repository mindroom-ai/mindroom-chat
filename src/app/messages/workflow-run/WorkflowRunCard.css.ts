import { keyframes, style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import * as disclosure from '../../ui/styles/MessageDisclosure.css';
import { Card as BaseCard } from '../question/QuestionCard.css';

const { space, radii, borderWidth } = config;

export const Card = style([
  BaseCard,
  { gap: space.S200, width: '100%', maxInlineSize: toRem(540), padding: space.S300 },
]);
export const Row = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  minInlineSize: 0,
  gap: space.S200,
});
export const Title = style({ fontWeight: 600, minInlineSize: 0, overflowWrap: 'anywhere' });

export const Pill = style({
  display: 'inline-block',
  maxInlineSize: '100%',
  minInlineSize: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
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

const tone = style([Pill, { border: 'none', fontWeight: 500, flexShrink: 0 }]);
export const StatusPill = styleVariants({
  starting: [tone, { backgroundColor: color.Surface.Container, color: color.Surface.OnContainer }],
  running: [tone, { backgroundColor: color.Primary.Container, color: color.Primary.OnContainer }],
  waiting: [tone, { backgroundColor: color.Warning.Container, color: color.Warning.OnContainer }],
  completed: [tone, { backgroundColor: color.Success.Container, color: color.Success.OnContainer }],
  failed: [tone, { backgroundColor: color.Critical.Container, color: color.Critical.OnContainer }],
  cancelled: [tone, { backgroundColor: color.Surface.Container, color: color.Surface.OnContainer }],
  interrupted: [
    tone,
    { backgroundColor: color.Warning.Container, color: color.Warning.OnContainer },
  ],
});

export const Phases = style([Row, { gap: space.S100, margin: 0, padding: 0, listStyle: 'none' }]);
export const SummaryText = style({ minInlineSize: 0, overflowWrap: 'anywhere' });
export const ClampedSummaryText = style([
  SummaryText,
  { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden' },
]);
export const LiveStatus = style({
  display: 'flex',
  alignItems: 'center',
  gap: space.S200,
  paddingInline: space.S200,
  paddingBlock: space.S100,
  borderRadius: radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
  border: `${borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  color: color.SurfaceVariant.OnContainer,
});
const dot = style({
  flex: 'none',
  inlineSize: toRem(6),
  blockSize: toRem(6),
  borderRadius: radii.Pill,
});
const pulse = keyframes({ '50%': { opacity: 0.35 } });
export const Pulse = style({
  animation: `${pulse} 1.6s infinite`,
  '@media': { '(prefers-reduced-motion: reduce)': { animation: 'none' } },
});
export const LiveStatusDot = styleVariants({
  active: [dot, { backgroundColor: color.Primary.Main }],
  waiting: [dot, { backgroundColor: color.Warning.Main }],
});
export const CriticalText = style({ color: color.Critical.Main, fontWeight: 500 });
export const ErrorLine = style({
  paddingInline: space.S200,
  paddingBlock: space.S100,
  borderRadius: radii.R300,
  backgroundColor: color.Critical.Container,
  color: color.Critical.OnContainer,
  overflowWrap: 'anywhere',
});
export const FreeTextInput = style({ flex: '1 1 auto', minInlineSize: 0 });

export const Surface = style([disclosure.Surface, { maxInlineSize: toRem(540) }]);
// Expanded shelves contain real message rows whose hover actions must not be clipped.
export const Shelf = style([Surface, { overflow: 'visible' }]);
export const Nested = style({ minInlineSize: 0, maxInlineSize: '100%' });
export const ReceiptHeader = style({ display: 'flex', alignItems: 'center', minInlineSize: 0 });
export const Toggle = style([disclosure.Header, { flex: 1, minInlineSize: 0 }]);
export const GraphAction = style({ flexShrink: 0, marginInlineEnd: space.S200 });
export const HeaderText = style({ flex: 1, minInlineSize: 0 });
export const HeaderLine = style([disclosure.Label, { display: 'block' }]);
export const Subtitle = style([HeaderLine, { fontWeight: 400 }]);
export const ShelfSummary = style({
  display: 'block',
  fontWeight: 400,
  overflowWrap: 'anywhere',
});
export const InterruptedText = style({ color: color.Warning.Main });
export const Body = style({ display: 'grid', minInlineSize: 0, gap: space.S200 });
export const ShelfBody = style([disclosure.Body, { paddingInline: space.S100 }]);
export const DotRow = style({ display: 'flex', alignItems: 'center', gap: space.S100 });
export const FinishedDot = styleVariants({
  completed: [dot, { backgroundColor: color.Success.Main }],
  failed: [dot, { backgroundColor: color.Critical.Main }],
  interrupted: [dot, { backgroundColor: color.Warning.Main }],
  cancelled: [dot, { backgroundColor: color.SurfaceVariant.OnContainer }],
});
