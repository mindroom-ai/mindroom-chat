import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import * as modelCss from './ModelChangeMarker.css';
import { focusRing, HighContrastTrigger } from './quietMarker.css';

export { Marker, Title, Model as Summary } from './ModelChangeMarker.css';

// Keep >= 4.5:1 WCAG AA contrast across all 23 palettes: resting P400 (0.9) is >= 5.35:1 on
// Surface/SurfaceVariant, and highlighted Primary.OnContainer on Primary.Container is >= 7.26:1.
export { HighContrastTrigger as Trigger };

// The PR and its reason wrap between the bolt and disclosure chevron.
export const AttentionTrigger = style([HighContrastTrigger, { flexWrap: 'nowrap' }]);

globalStyle('[data-message-highlight] > [data-trigger-wake]', {
  backgroundColor: color.Primary.Container,
});

export const Panel = style([
  modelCss.Panel,
  {
    gap: config.space.S100,
    alignSelf: 'stretch',
    paddingInlineEnd: `calc(${config.space.S200} + ${config.borderWidth.B600})`,
  },
]);

export const PanelHeader = style({
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S200,
  minInlineSize: 0,
});

export const Meta = style({
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});

// Time applies P300 (0.75) opacity on its own; inside Meta (already P400 / 0.9), keep it at 1 so
// opacity does not compound below WCAG AA contrast.
globalStyle(`${Meta} time`, {
  opacity: 1,
});

export const MetaLink = style({
  borderRadius: config.radii.R300,
  textDecoration: 'underline',
  textUnderlineOffset: toRem(2),
});

export const CopyButton = style({
  '@media': { '(pointer: coarse)': { minBlockSize: 44, minInlineSize: 44 } },
  display: 'inline-grid',
  placeItems: 'center',
  flexShrink: 0,
  marginInlineStart: 'auto',
  padding: config.space.S100,
  border: 0,
  borderRadius: config.radii.R300,
  background: 'transparent',
  color: 'inherit',
  opacity: config.opacity.P400,
  cursor: 'pointer',
  transition: 'opacity 120ms ease, color 120ms ease, background-color 120ms ease',
  selectors: {
    '&:hover, &:focus-visible': {
      opacity: 1,
      color: color.Primary.OnContainer,
      background: color.Primary.Container,
    },
    '&:focus-visible': focusRing,
  },
});

export const Prompt = style({
  margin: 0,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});

// Inline links keep the panel's text contrast across every palette; mention pills keep their
// container surface and non-underlined chip styling from CustomHtml.css.
globalStyle(`${Prompt} a:not([class])`, {
  color: 'inherit',
  textDecoration: 'underline',
  textUnderlineOffset: toRem(2),
});

globalStyle(`${Prompt} a:focus-visible`, {
  ...focusRing,
  borderRadius: config.radii.R300,
});

export const InlineCode = style({
  fontFamily: 'var(--font-mono)',
  fontSize: '0.92em',
  paddingBlock: toRem(1),
  paddingInline: config.space.S100,
  borderRadius: config.radii.R300,
  background: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});

export const Payload = style({
  margin: 0,
  paddingBlock: config.space.S100,
  paddingInline: config.space.S200,
  maxBlockSize: toRem(280),
  overflow: 'auto',
  border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.R300,
  background: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  fontFamily: 'var(--font-mono)',
  fontSize: toRem(12),
  lineHeight: 1.5,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  textAlign: 'start',
  selectors: { '&:focus-visible': focusRing },
});
