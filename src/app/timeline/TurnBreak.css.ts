import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

// A break in the page: a dashed line across the thread with a pill in its middle, as the date
// and unread dividers are a hairline with a label (roomTimelineRows.tsx DividerLabel).

export const TurnBreak = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
  alignItems: 'center',
  columnGap: config.space.S200,
  padding: `${config.space.S200} ${config.space.S400}`,
});

export const MembershipBreak = style([
  TurnBreak,
  {
    gridTemplateColumns: 'minmax(12px, 1fr) minmax(0, auto) minmax(12px, 1fr)',
  },
]);

export const Line = style({
  borderBlockStart: `1px dashed ${color.SurfaceVariant.ContainerLine}`,
});

export const Pill = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S200,
  minHeight: toRem(26),
  maxWidth: '100%',
  padding: `0 ${config.space.S300}`,
  borderRadius: config.radii.Pill,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  fontSize: toRem(12),
  fontWeight: config.fontWeight.W500,
  lineHeight: 1.4,
  whiteSpace: 'nowrap',
  cursor: 'pointer',
  selectors: {
    '&:hover': {
      background: color.SurfaceVariant.Container,
      borderColor: color.SurfaceVariant.ContainerActive,
    },
    '&:focus-visible': {
      outline: `2px solid ${color.Primary.Main}`,
      outlineOffset: '2px',
    },
  },
});

export const MembershipPill = style([
  Pill,
  {
    justifyContent: 'center',
    minWidth: 0,
    padding: `${toRem(3)} ${config.space.S300}`,
    lineHeight: 1.35,
    textAlign: 'center',
    whiteSpace: 'normal',
  },
]);

export const PillLabel = style({
  minWidth: 0,
});

export const Chevron = style({
  flexShrink: 0,
});

/** The dots on each side of a folded turn's count, which a screen reader skips. */
export const Dots = style({
  letterSpacing: toRem(1),
});

export const SilentBreak = style([MembershipBreak, { paddingBlock: 0 }]);
export const SilentPill = style([Pill, { minWidth: 0 }]);
export const SilentLabel = style([PillLabel, { overflow: 'hidden', textOverflow: 'ellipsis' }]);
export const AuditMuted = style({ color: color.SurfaceVariant.OnContainer });
export const AuditError = style([AuditMuted, { flexShrink: 0 }]);
export const AuditPanel = style({
  display: 'grid',
  gap: config.space.S100,
  margin: `${config.space.S100} ${config.space.S500}`,
  fontSize: toRem(12),
  overflowWrap: 'anywhere',
});
export const AuditCard = style([
  AuditPanel,
  {
    margin: 0,
    padding: config.space.S300,
    border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
    borderRadius: config.radii.R300,
    background: color.Surface.Container,
    color: color.Surface.OnContainer,
  },
]);
export const AuditOutcome = style({
  paddingInline: config.space.S200,
  borderRadius: config.radii.Pill,
  background: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
export const AuditPrompt = style({ whiteSpace: 'pre-wrap' });
