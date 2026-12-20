import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { SheetRow } from '../../ui/DialogChrome.css';
import { ButtonFace } from '../../ui/kit/Button.css';

const triggerPadding = toRem(4);
export const Trigger = style({
  selectors: { '&&': { gap: toRem(3), paddingInline: triggerPadding } },
});
globalStyle(`${Trigger} > ${ButtonFace}`, {
  '@media': { '(pointer: coarse)': { paddingInline: triggerPadding } },
});

export const Panel = style({ inlineSize: 'min(25rem, calc(100vi - 2rem))' });
export const Body = style({ display: 'grid', gap: config.space.S100, padding: config.space.S300 });
export const Row = style([
  SheetRow,
  { display: 'flex', alignItems: 'center', gap: config.space.S200 },
]);
export const TitleButton = style({
  minInlineSize: 0,
  flex: 1,
  selectors: { '&&': { justifyContent: 'start' } },
});
globalStyle(`${TitleButton} > ${ButtonFace}`, {
  '@media': { '(pointer: coarse)': { inlineSize: '100%', justifyContent: 'start' } },
});
export const Title = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  minInlineSize: 0,
  textAlign: 'start',
});
export const Unlink = style({
  flexShrink: 0,
  maxInlineSize: '50%',
  overflowWrap: 'anywhere',
  selectors: { '&&': { whiteSpace: 'normal' } },
  '@media': { '(pointer: coarse)': { minBlockSize: toRem(44) } },
});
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
