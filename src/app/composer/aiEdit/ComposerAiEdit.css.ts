import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { ButtonFace } from '../../ui/kit/Button.css';
import { glassFloating, glassOutline, glassSurface } from '../../ui/styles/Glass.css';
import { MIN_TARGET, touchTarget } from '../../ui/styles/touchTarget';

export const Anchor = style({ position: 'relative' });
export const Docked = style({
  padding: '8px 14px',
  borderBlockEnd: `${config.borderWidth.B300} solid color-mix(in srgb, ${color.SurfaceVariant.ContainerLine} 55%, transparent)`,
  backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 28%, transparent)`,
  color: color.SurfaceVariant.OnContainer,
});
export const Phone = style({ maxInlineSize: '100%' });
export const FloatingPill = style([
  glassSurface({ level: 'overlay', variant: 'Surface' }),
  glassFloating,
  glassOutline,
  {
    position: 'absolute',
    insetBlockStart: 0,
    insetInlineStart: 0,
    zIndex: 3,
    visibility: 'hidden',
    maxInlineSize: '100%',
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: toRem(2),
    rowGap: toRem(4),
    padding: 4,
    '@media': { '(pointer: coarse)': { paddingBlock: 0 } },
    borderRadius: config.radii.Pill,
    userSelect: 'none',
    WebkitUserSelect: 'none',
    WebkitTouchCallout: 'none',
  },
]);
export const PhoneSelection = style([
  FloatingPill,
  {
    insetBlockStart: 'auto',
    insetBlockEnd: `calc(100% + ${config.space.S200})`,
    visibility: 'visible',
  },
]);
export const Hairline = style({
  inlineSize: 1,
  blockSize: 14,
  backgroundColor: color.Surface.ContainerLine,
});
export const SparkleIcon = style({
  inlineSize: config.size.X400,
  blockSize: config.size.X400,
  flexShrink: 0,
});

export const ActionButton = style({ flexShrink: 0 });
const actionFaceBlock = toRem(28);
globalStyle(`${FloatingPill} ${ActionButton} > ${ButtonFace}`, {
  '@media': { '(pointer: coarse)': { minBlockSize: actionFaceBlock, paddingInline: toRem(10) } },
});

// Only the phone selection menu has the divider; floating status and review keep their layout.
const selectionMenu = `${PhoneSelection}:has(> ${Hairline})`;
const actionMargin = `calc(${toRem(4)} - max(0px, (${MIN_TARGET} - ${actionFaceBlock}) / 2))`;
const actionOverhang = `max(0px, -1 * ${actionMargin})`;
globalStyle(selectionMenu, {
  '@media': {
    '(pointer: coarse)': {
      // Reserve both overhangs between rows and keep the lower hit edge clear of the composer.
      rowGap: `calc(max(4px, ${toRem(4)}) + 2 * ${actionOverhang})`,
      insetBlockEnd: `calc(100% + ${config.space.S200} + ${actionOverhang})`,
      // Keep single-row corners when more actions wrap inside the painted shell.
      borderRadius: toRem(18),
    },
  },
});
globalStyle(`${selectionMenu} > ${ActionButton}`, {
  '@media': { '(pointer: coarse)': { marginBlock: actionMargin } },
});
export const PresetChip = style([
  ActionButton,
  { '@media': { 'not (pointer: coarse)': { selectors: { '&&': { minBlockSize: toRem(24) } } } } },
]);

export const Prompt = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: toRem(8),
  // Leave room for the icon's touch reach, even if the icon fills its row.
  '@media': { '(pointer: coarse)': { rowGap: toRem(14) } },
  padding: '10px 14px 9px',
});
export const Command = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: toRem(8),
  selectors: { [`${Phone} &`]: { columnGap: toRem(6) } },
  // If the command group wraps below the field, give the icons their full reach.
  '@media': {
    'not (pointer: coarse)': { selectors: { [`${Phone} &`]: { rowGap: toRem(6) } } },
  },
});
export const InputWrap = style({ flex: '1 1 10rem', minInlineSize: 'min(100%, 10rem)' });
export const CommandActions = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(6),
  flexShrink: 0,
  marginInlineStart: 'auto',
});
export const IconAction = style([
  touchTarget(toRem(2), '', { blockReach: toRem(8) }),
  { selectors: { '&&': { inlineSize: toRem(28), blockSize: toRem(28) } } },
]);
export const Presets = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  columnGap: toRem(6),
  rowGap: toRem(6),
});
export const Scope = style({
  marginInlineStart: 'auto',
  fontSize: '0.75rem',
  fontWeight: 500,
  opacity: 0.6,
});
export const Validation = style({ fontSize: '0.78125rem', color: color.Critical.Main });

export const Row = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: '6px 10px',
});
export const Actions = style({
  display: 'inline-flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  maxInlineSize: '100%',
  columnGap: toRem(4),
  rowGap: toRem(4),
  marginInlineStart: 'auto',
});
export const Status = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  minInlineSize: 0,
  fontSize: '0.8125rem',
  fontWeight: 500,
  lineHeight: 1.4,
  overflowWrap: 'anywhere',
});
export const StatusText = style({ opacity: 0.85 });
export const ErrorText = style({ color: color.Critical.Main });
export const AccentIcon = style({ flexShrink: 0, color: color.Primary.Main });
const pulse = keyframes({ '50%': { opacity: 0.45 } });
export const Listening = style({
  flexShrink: 0,
  inlineSize: 8,
  blockSize: 8,
  borderRadius: '50%',
  backgroundColor: color.Critical.Main,
  '@media': { '(prefers-reduced-motion: no-preference)': { animation: `${pulse} 1.2s infinite` } },
});
export const Diff = style({
  marginBlockStart: 8,
  padding: '8px 11px',
  borderRadius: config.radii.R300,
  backgroundColor: `color-mix(in srgb, ${color.Surface.Container} 65%, transparent)`,
  border: `1px solid color-mix(in srgb, ${color.SurfaceVariant.ContainerLine} 45%, transparent)`,
  fontSize: '0.8125rem',
  lineHeight: 1.55,
  maxBlockSize: '8.5rem',
  overflow: 'auto',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
});
const DiffChange = style({ borderRadius: 4, padding: '1px 4px', marginInline: 1 });
export const Removed = style([
  DiffChange,
  {
    color: color.Critical.OnContainer,
    backgroundColor: `color-mix(in srgb, ${color.Critical.Main} 12%, transparent)`,
  },
]);
export const Added = style([
  DiffChange,
  {
    color: color.Success.OnContainer,
    backgroundColor: `color-mix(in srgb, ${color.Success.Main} 14%, transparent)`,
    textDecoration: 'none',
  },
]);
