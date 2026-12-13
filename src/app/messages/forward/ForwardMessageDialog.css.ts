import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { SheetRow } from '../../ui/DialogChrome.css';

export const Fields = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: config.space.S200,
});
// Give the destination list and the options room to scroll independently above the pinned actions.
export const Options = style({ maxBlockSize: 'clamp(3.5rem, calc(50svh - 5rem), 18rem)' });
export const OptionFields = style([Fields, { padding: toRem(4) }]);
export const Group = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: config.space.S100,
});
globalStyle(`${Group} h3`, { color: color.Surface.OnContainer });
export const Preview = style({
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-line',
  display: '-webkit-box',
  WebkitLineClamp: 3,
  WebkitBoxOrient: 'vertical',
});
export const Row = style([
  SheetRow,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S200,
    minBlockSize: toRem(44),
    padding: config.space.S100,
    border: `1px solid ${color.Surface.ContainerLine}`,
    selectors: {
      '&[data-selected], &[data-selected]:is(:hover, :focus-within)': {
        backgroundColor: color.Primary.Container,
        color: color.Primary.OnContainer,
        borderColor: color.Primary.ContainerLine,
      },
    },
  },
]);
export const TargetText = style({ minInlineSize: 0, flexGrow: 1 });
export const Warning = style({
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
  borderRadius: config.radii.R300,
  padding: config.space.S100,
  overflowWrap: 'anywhere',
});
