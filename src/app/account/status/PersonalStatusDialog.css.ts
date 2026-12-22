import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Form = style({ display: 'flex', flexDirection: 'column', minBlockSize: 0 });
export const Fields = style({
  display: 'grid',
  gap: config.space.S300,
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
});
export const Presets = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S100 });
export const Failed = style({ color: color.Critical.Main });
export const Actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  gap: config.space.S200,
});
