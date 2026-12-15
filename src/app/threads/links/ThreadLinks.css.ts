import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Panel = style({ inlineSize: 'min(25rem, calc(100vi - 2rem))' });
export const Body = style({ display: 'grid', gap: config.space.S300, padding: config.space.S300 });
export const Group = style({ display: 'grid', gap: config.space.S100 });
export const Entry = style({
  border: `1px solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R300,
  padding: config.space.S200,
  display: 'grid',
  gap: config.space.S100,
});
export const TitleButton = style({
  minInlineSize: 0,
  flex: 1,
  selectors: { '&&': { justifyContent: 'start', paddingInline: config.space.S100 } },
});
export const Reasons = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S100 });
export const Options = style({
  display: 'grid',
  minBlockSize: 0,
  gridTemplateRows: 'auto minmax(0, 1fr)',
  maxBlockSize: 'min(18rem, 40dvh)',
});
export const Paste = style({ marginBlockStart: config.space.S300 });
export const Markers = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S100,
  marginBlock: toRem(3),
});
export const Heading = style({
  padding: config.space.S200,
  paddingInlineStart: config.space.S300,
  borderBlockEnd: `1px solid ${color.Surface.ContainerLine}`,
});
