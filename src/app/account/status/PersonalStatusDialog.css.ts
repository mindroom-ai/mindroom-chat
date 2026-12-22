import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Failed = style({ color: color.Critical.Main });
export const Actions = style({
  display: 'flex',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  gap: config.space.S200,
});
