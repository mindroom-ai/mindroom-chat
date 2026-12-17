import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Working = style({
  verticalAlign: 'top',
  color: `color-mix(in srgb, ${color.Primary.Main} 55%, ${color.Surface.OnContainer})`,
  fontWeight: config.fontWeight.W600,
});
export const MetaSuffix = style({
  flexShrink: 0,
  maxInlineSize: '100%',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
});
export const LiveMeta = style([MetaSuffix, { fontVariantNumeric: 'tabular-nums' }]);
export const Chevron = style({ flexShrink: 0 });
export const AuditMuted = style({ color: color.SurfaceVariant.OnContainer });
const auditBorder = `1px solid ${color.SurfaceVariant.ContainerLine}`;
const auditPadding = `${config.space.S200} ${config.space.S300}`;
export const AuditPanel = style({
  margin: `${config.space.S100} ${config.space.S500}`,
  border: auditBorder,
  borderRadius: config.radii.R300,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  fontSize: toRem(12),
  overflowWrap: 'anywhere',
  overflow: 'hidden',
});
export const AuditCard = style({
  display: 'grid',
  gap: config.space.S200,
  padding: config.space.S300,
});
export const AuditInset = style({
  borderBlockStart: auditBorder,
  background: `color-mix(in srgb, ${color.SurfaceVariant.Container} 55%, ${color.Surface.Container})`,
});
export const AuditLine = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  columnGap: config.space.S200,
  rowGap: config.space.S100,
  minWidth: 0,
});
export const AuditMeta = style([AuditLine, AuditMuted, { columnGap: config.space.S100 }]);
export const AuditId = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  minWidth: 0,
});
export const AuditOutcome = style([
  AuditMuted,
  {
    padding: `${toRem(2)} ${toRem(8)}`,
    borderRadius: config.radii.Pill,
    background: color.SurfaceVariant.Container,
    fontWeight: config.fontWeight.W500,
  },
]);
export const AuditPrompt = style([
  AuditMuted,
  {
    whiteSpace: 'pre-wrap',
    padding: auditPadding,
    borderRadius: config.radii.R300,
    background: color.SurfaceVariant.Container,
  },
]);
export const AuditTools = style({ display: 'grid', gap: config.space.S100 });
export const AuditGroupHeader = style([AuditMuted, { padding: auditPadding }]);
export const AuditItem = style({
  selectors: { '&:not(:first-child)': { borderBlockStart: auditBorder } },
});
export const AuditRowButton = style([
  AuditLine,
  {
    width: '100%',
    padding: auditPadding,
    border: 0,
    background: 'transparent',
    color: color.Surface.OnContainer,
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    selectors: {
      '&:hover': { background: color.SurfaceVariant.Container },
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
    },
  },
]);
export const AuditRowStats = style([
  AuditMeta,
  { marginInlineStart: 'auto', columnGap: config.space.S200 },
]);
export const AuditRowError = style([
  AuditOutcome,
  { background: color.Warning.Container, color: color.Warning.OnContainer },
]);
export const AuditFooter = style([
  AuditRowButton,
  { justifyContent: 'center', borderBlockStart: auditBorder },
]);
