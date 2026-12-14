import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchBlockReach, touchInlineReach } from '../../ui/kit/Button.css';

const rim = `1px solid color-mix(in srgb, ${color.Surface.ContainerLine} 68%, transparent)`;

export const Fields = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: config.space.S200,
});
// Bound long lists without creating a second scroll area for the usual handful of rooms.
export const Destinations = style({ maxBlockSize: 'clamp(12rem, 38svh, 16rem)' });
export const Group = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: config.space.S100,
  paddingInlineEnd: config.space.S300,
  selectors: { '& + &': { marginBlockStart: config.space.S200 } },
});
globalStyle(`${Group} h3`, { color: color.Surface.OnContainer });
export const GroupRows = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  border: rim,
  borderRadius: config.radii.R400,
  overflow: 'hidden',
});
export const Preview = style({
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-line',
  display: '-webkit-box',
  WebkitLineClamp: 3,
  WebkitBoxOrient: 'vertical',
});
export const Row = style({
  // Rows abut, so the button's entire touch target stays inside the row.
  vars: { [touchInlineReach]: '0px', [touchBlockReach]: '0px' },
  minBlockSize: toRem(44),
  padding: `${config.space.S100} ${config.space.S200}`,
  textAlign: 'start',
  selectors: {
    '&&': { border: 0, borderRadius: 0, lineHeight: 1.35, whiteSpace: 'normal' },
    '&& + &': { borderBlockStart: rim },
    '&&:hover:not(:disabled)': {
      backgroundColor: `color-mix(in srgb, ${color.Surface.ContainerHover} 75%, transparent)`,
    },
    '&&[aria-pressed="true"], &&[aria-pressed="true"]:hover:not(:disabled)': {
      backgroundColor: `color-mix(in srgb, ${color.Primary.Main} 14%, transparent)`,
    },
    // Keep the reason a destination is unavailable readable on the disabled button.
    '&&[data-blocked]': { opacity: 1 },
    '&&&&:focus-visible': {
      outlineOffset: -2,
      boxShadow: `inset 0 0 0 2px ${color.Other.FocusRing}`,
    },
  },
  '@media': { '(pointer: coarse)': { minBlockSize: 'max(44px, 2.75rem)' } },
});
export const TargetText = style({ minInlineSize: 0, flexGrow: 1 });
globalStyle(`${Row} > :not(${TargetText})`, { flexShrink: 0 });
export const SelectedCheck = style({ color: color.Primary.Main });
export const Warning = style({
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  borderRadius: config.radii.R300,
  padding: config.space.S100,
  overflowWrap: 'anywhere',
});
