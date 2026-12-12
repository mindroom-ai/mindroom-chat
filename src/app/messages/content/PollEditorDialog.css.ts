import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import * as chrome from '../../ui/DialogChrome.css';

export const TitleBar = style([chrome.SheetTitleBar, { display: 'flex', alignItems: 'center' }]);
export const Title = style({ flex: 1, margin: 0, fontSize: toRem(18) });
export const Form = style({
  display: 'flex',
  flexDirection: 'column',
  minBlockSize: 0,
  gap: toRem(12),
});
export const Scroll = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(12),
  padding: config.space.S300,
});
export const Field = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(5),
  minInlineSize: 0,
});
export const Label = style({
  color: color.Surface.OnContainer,
  fontWeight: config.fontWeight.W600,
  fontSize: toRem(14),
});
export const Fieldset = style([Field, { border: 0, padding: 0, margin: 0 }]);
const controlLine = `color-mix(in srgb, ${color.Surface.OnContainer} 75%, ${color.Surface.Container})`;
export const Input = style({
  boxSizing: 'border-box',
  inlineSize: '100%',
  minInlineSize: 0,
  paddingBlock: toRem(9),
  paddingInline: toRem(11),
  border: `${config.borderWidth.B300} solid ${controlLine}`,
  borderRadius: config.radii.R300,
  background: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  font: 'inherit',
  selectors: {
    '&:focus-visible': {
      outline: `${toRem(2)} solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
    },
  },
});
export const Answers = style({ display: 'flex', flexDirection: 'column', gap: toRem(8) });
export const AnswerRow = style([
  chrome.SheetRow,
  {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto auto auto',
    alignItems: 'center',
    gap: toRem(5),
  },
]);
export const Button = style({
  border: `${config.borderWidth.B300} solid ${controlLine}`,
  borderRadius: config.radii.R300,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  font: 'inherit',
  padding: `${toRem(7)} ${toRem(10)}`,
  cursor: 'pointer',
  selectors: {
    '&:hover:not(:disabled)': { borderColor: color.Surface.OnContainer },
    '&:focus-visible': {
      outline: `${toRem(2)} solid ${color.Primary.Main}`,
      outlineOffset: toRem(2),
    },
    '&:disabled': { opacity: 0.55, cursor: 'default' },
  },
});
export const Remove = style({
  paddingInline: toRem(8),
  background: color.Critical.Container,
  color: color.Critical.OnContainer,
});
export const Note = style({
  color: color.SurfaceVariant.OnContainer,
  fontSize: toRem(13),
  lineHeight: 1.45,
  margin: 0,
});
export const Error = style({
  margin: 0,
  background: color.Critical.Container,
  color: color.Critical.OnContainer,
  padding: toRem(7),
  borderRadius: config.radii.R300,
  fontSize: toRem(13),
});
export const Footer = style([
  chrome.SheetFooter,
  { display: 'flex', justifyContent: 'flex-end', gap: toRem(8) },
]);
