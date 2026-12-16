import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Panel = style({ inlineSize: 'min(25rem, calc(100vi - 2rem))' });
export const Body = style({ display: 'grid', gap: config.space.S100, padding: config.space.S300 });
export const TitleButton = style({
  minInlineSize: 0,
  flex: 1,
  selectors: { '&&': { justifyContent: 'start' } },
});
export const Title = style({ display: 'grid', minInlineSize: 0, textAlign: 'start' });
export const Options = style({
  display: 'grid',
  minBlockSize: 0,
  gridTemplateRows: 'auto minmax(0, 1fr)',
  maxBlockSize: 'min(18rem, 40dvh)',
});
export const Paste = style({ marginBlockStart: config.space.S300 });
export const Heading = style({
  padding: config.space.S200,
  paddingInlineStart: config.space.S300,
  borderBlockEnd: `1px solid ${color.Surface.ContainerLine}`,
});
