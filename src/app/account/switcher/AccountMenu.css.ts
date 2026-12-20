import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { menuItemRadius } from '../../ui/glass/Surface.css';

export const MenuSurface = style({
  inlineSize: toRem(272),
  maxInlineSize: 'calc(100vw - 5rem)',
  maxBlockSize:
    'calc(100dvh - 1rem - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px))',
  display: 'flex',
  flexDirection: 'column',
  overflow: 'hidden',
});

// Keep the glass rim still; only this inner viewport scrolls when both regions cannot fit.
export const MenuViewport = style({
  display: 'grid',
  // Keep both scrollports useful, and size the footer to its actual contents before either grows.
  gridTemplateRows: `repeat(2, minmax(${toRem(44)}, max-content)) max-content`,
  minBlockSize: 0,
  overflowY: 'auto',
  overscrollBehavior: 'contain',
});

export const NativeMenu = style({
  display: 'grid',
  gridRow: '2 / 4',
  gridTemplateRows: 'subgrid',
});

export const MenuScrollBody = style({
  minBlockSize: 0,
  overflowY: 'auto',
  // An item scrolled into view keeps room for its focus ring.
  scrollPaddingBlock: toRem(6),
});

export const Identity = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  textAlign: 'center',
  padding: `${toRem(18)} ${toRem(13)} ${toRem(14)}`,
  gap: toRem(3),
});

export const HeaderName = style({
  maxInlineSize: '100%',
  marginBlockStart: config.space.S100,
  selectors: { '&&': { fontSize: toRem(17), lineHeight: 1.3 } },
});

export const HeaderUserId = style({ maxInlineSize: '100%' });

export const Actions = style({
  display: 'flex',
  justifyContent: 'center',
  gap: toRem(6),
  marginInline: toRem(13),
  marginBlockEnd: config.space.S200,
});

export const PairedActions = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
});

const Control = style({
  minInlineSize: 0,
  border: 0,
  borderRadius: config.radii.R300,
  backgroundColor: 'transparent',
  color: color.Surface.OnContainer,
  fontSize: config.fontSize.B400,
  fontWeight: config.fontWeight.W500,
  lineHeight: 1.25,
  cursor: 'pointer',
  selectors: {
    '&:hover': { backgroundColor: color.Surface.ContainerHover },
    '&:active': { backgroundColor: color.Surface.ContainerActive },
    '&:focus-visible': {
      outline: `${config.borderWidth.B400} solid ${color.Primary.Main}`,
      outlineOffset: `calc(0px - ${config.borderWidth.B400})`,
    },
  },
});

export const ActionButton = style([
  Control,
  {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    alignContent: 'center',
    justifyContent: 'center',
    gap: `${toRem(2)} ${config.space.S100}`,
    minBlockSize: toRem(37),
    padding: `${config.space.S100} ${toRem(5)}`,
    border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
    backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 32%, transparent)`,
    selectors: { [`${PairedActions} &`]: { paddingInline: toRem(1) } },
  },
]);

export const ControlLabel = style({ minInlineSize: 0, overflowWrap: 'anywhere' });
export const IconShrink = style({ flexShrink: 0 });
export const ActionIcon = style([IconShrink, { color: color.Primary.Main }]);

export const Accounts = style({
  padding: `${config.space.S100} ${toRem(13)} ${config.space.S200}`,
});

export const AccountsHead = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S100,
  overflowWrap: 'anywhere',
  paddingInline: toRem(7),
});

export const ManageButton = style({
  marginInlineEnd: toRem(-6),
  selectors: { '&&': { inlineSize: 'auto', color: color.Primary.Main } },
});

export const AccountRow = style({
  selectors: {
    '&&': {
      blockSize: 'auto',
      minBlockSize: toRem(46),
      padding: `${toRem(5)} ${toRem(7)}`,
    },
  },
});

export const TextColumn = style({ minInlineSize: 0, flexGrow: 1, textAlign: 'start' });
export const AccountId = style({ whiteSpace: 'normal', overflowWrap: 'anywhere' });
export const RowArrow = style([IconShrink, { opacity: config.opacity.P300 }]);
export const Divider = style({ opacity: config.opacity.P300 });

export const SplitFooter = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
  gap: config.space.S100,
  padding: `${toRem(6)} ${config.space.S200}`,
});

export const SplitFooterButton = style([
  Control,
  {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: config.space.S100,
    minBlockSize: toRem(34),
    padding: `${config.space.S100} 0`,
    borderRadius: menuItemRadius,
    textAlign: 'start',
  },
]);

export const SplitFooterSignOut = style({
  color: color.Critical.Main,
  position: 'relative',
  selectors: {
    '&::before': {
      content: '""',
      position: 'absolute',
      insetInlineStart: toRem(-2),
      insetBlock: toRem(7),
      borderInlineStart: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
      pointerEvents: 'none',
    },
    '&:hover': { backgroundColor: color.Critical.Container, color: color.Critical.OnContainer },
    '&:active': {
      backgroundColor: color.Critical.ContainerActive,
      color: color.Critical.OnContainer,
    },
    '&:focus-visible': { outlineColor: color.Critical.Main },
  },
});

export const PluginControls = style({
  padding: `${config.space.S100} ${toRem(13)}`,
  selectors: { '&:empty': { display: 'none' } },
});
