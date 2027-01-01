import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const disclosure = {
  fine: 34,
  touch: 44,
  narrow: 520,
  capsuleMinRem: 1.75,
  railPaddingRem: 1,
} as const;
export const coarseDisclosureQuery = '(pointer: coarse)';

const accentLine = createVar();
const line = color.SurfaceVariant.ContainerLine;
const outline = (linePercent: number) =>
  `color-mix(in srgb, ${line} ${linePercent}%, ${color.Surface.OnContainer})`;

export const Divider = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(6px, 1fr) minmax(0, auto) minmax(6px, 1fr)',
  alignItems: 'center',
  paddingInline: `${disclosure.railPaddingRem}rem`,
  containerType: 'inline-size',
  color: `color-mix(in srgb, ${color.Surface.OnContainer} 86%, transparent)`,
  selectors: {
    '&::before, &::after': {
      content: '""',
      borderBlockStart: `1px solid ${fallbackVar(accentLine, line)}`,
    },
  },
});

export const Separator = style([Divider, { paddingBlock: toRem(3) }]);
export const UnreadSeparator = style([
  Separator,
  { color: color.Success.OnContainer, vars: { [accentLine]: color.Success.ContainerLine } },
]);

export const Control = style({
  appearance: 'none',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minInlineSize: 0,
  minBlockSize: `${disclosure.fine}px`,
  padding: 0,
  border: 0,
  borderRadius: config.radii.Pill,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  cursor: 'pointer',
  selectors: {
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
  },
  '@media': { [coarseDisclosureQuery]: { minBlockSize: `${disclosure.touch}px` } },
  '@container': {
    [`(max-width: ${disclosure.narrow}px)`]: { minBlockSize: `${disclosure.touch}px` },
  },
});

export const Capsule = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: config.space.S200,
  minInlineSize: 0,
  minBlockSize: `${disclosure.capsuleMinRem}rem`,
  paddingBlock: toRem(4),
  paddingInline: toRem(14),
  border: `1px solid ${fallbackVar(accentLine, outline(92))}`,
  borderRadius: config.radii.Pill,
  background: `color-mix(in srgb, ${color.SurfaceVariant.Container} 35%, ${color.Surface.Container})`,
  fontSize: toRem(13),
  fontWeight: config.fontWeight.W500,
  lineHeight: toRem(18),
  textAlign: 'center',
  overflowWrap: 'anywhere',
  selectors: {
    [`${Control}:is(:hover, [aria-expanded="true"]) &`]: {
      color: color.Surface.OnContainer,
      background: color.SurfaceVariant.Container,
      borderColor: outline(80),
    },
  },
  '@container': { '(max-width: 360px)': { paddingInline: toRem(11), gap: config.space.S100 } },
});

export const LabelGroup = style({ display: 'inline-flex', alignItems: 'center', minInlineSize: 0 });
export const Label = style({ minInlineSize: 0 });
export const TruncatedLabel = style([
  Label,
  { overflow: 'hidden', textOverflow: 'ellipsis', textAlign: 'start', whiteSpace: 'nowrap' },
]);
export const Working = style({
  display: 'inline-flex',
  verticalAlign: 'top',
  fontWeight: config.fontWeight.W600,
});
export const ScheduledIcon = style({
  marginInlineEnd: config.space.S200,
  verticalAlign: 'text-bottom',
});
export const LiveMeta = style({
  flexShrink: 0,
  whiteSpace: 'pre',
  color: color.SurfaceVariant.OnContainer,
  fontVariantNumeric: 'tabular-nums',
});
export const Chevron = style({ flexShrink: 0 });

export const Activity = style([
  Divider,
  {
    gridTemplateColumns: 'minmax(0, auto) minmax(6px, 1fr)',
    columnGap: config.space.S200,
    color: color.SurfaceVariant.OnContainer,
    selectors: { '&::before': { content: 'none' } },
  },
]);
export const ActivityCaption = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S200,
  minInlineSize: 0,
  paddingInline: config.space.S200,
  fontSize: toRem(13),
  textAlign: 'start',
  selectors: { [`${Control}:hover &`]: { color: color.Surface.OnContainer } },
});
