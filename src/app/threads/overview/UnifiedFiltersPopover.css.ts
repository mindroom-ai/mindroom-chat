import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Clear } from './ThreadFilterDropdown.css';

export const Popover = style({ inlineSize: toRem(424), display: 'grid', gap: config.space.S100 });
export const Body = style({
  display: 'grid',
  gap: config.space.S100,
  gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr)',
  '@container': { '(max-width: 27rem)': { gridTemplateColumns: 'minmax(0, 1fr)' } },
});
export const Tabs = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S100,
  alignContent: 'start',
  '@container': { '(min-width: 27.01rem)': { flexDirection: 'column', alignContent: 'stretch' } },
});
export const Tab = style([
  Clear,
  {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: config.space.S100,
    color: color.SurfaceVariant.OnContainer,
    textAlign: 'start',
    overflowWrap: 'anywhere',
    selectors: {
      '&[aria-selected="true"]': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
      },
    },
  },
]);
export const Badge = style({
  paddingInline: config.space.S100,
  borderRadius: config.radii.Pill,
  fontVariantNumeric: 'tabular-nums',
  fontSize: toRem(12),
  color: color.Primary.OnContainer,
  backgroundColor: color.Primary.Container,
  border: `${config.borderWidth.B300} solid ${color.Primary.ContainerLine}`,
});
export const Panel = style({ minInlineSize: 0 });
export const Visibility = style({ display: 'grid', gap: config.space.S100 });
