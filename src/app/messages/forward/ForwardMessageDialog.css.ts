import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

// Keep the options near Send without letting them crowd out the room picker on short screens.
export const Destinations = style({
  display: 'grid',
  flex: '1 1 0',
  minBlockSize: 0,
  gridTemplateRows: 'minmax(0, 1fr) fit-content(50%)',
});
export const Options = style({ paddingBlock: config.space.S300 });
export const Scroll = style({ paddingInline: config.space.S400 });
export const Fields = style({
  display: 'grid',
  gap: config.space.S200,
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
  flexShrink: 0,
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
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: config.space.S300,
  minBlockSize: toRem(44),
  paddingBlock: config.space.S100,
  paddingInline: config.space.S200,
});
export const TargetText = style({ minInlineSize: 0, flexGrow: 1, overflowWrap: 'anywhere' });
export const Selected = style({ backgroundColor: color.Primary.Container });
export const Warning = style({ color: color.Warning.OnContainer, overflowWrap: 'anywhere' });
export const Thread = style({
  inlineSize: '100%',
  minBlockSize: toRem(36),
  border: `1px solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R300,
  paddingInline: config.space.S200,
  color: color.Background.OnContainer,
  background: color.Background.Container,
});
