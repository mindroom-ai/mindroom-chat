import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Form = style({ display: 'flex', flexDirection: 'column', minBlockSize: 0 });
export const Fields = style({
  display: 'grid',
  gap: config.space.S200,
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
});
export const Presets = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S100 });
// Keep the shared touch-target height from shrinking the note to one line on phones.
export const Note = style({ minBlockSize: '5rem' });
// Keep the empty live region mounted and exposed before a confirmation arrives.
export const Confirmation = style({
  ':empty': { marginBlockEnd: `calc(-1 * ${config.space.S200})` },
});
