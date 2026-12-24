import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

// The meeting strip, held to one row: the text gives way, never the buttons.
export const Bar = style({
  flexWrap: 'nowrap',
  '@media': {
    // The buttons bring their own touch room.
    '(pointer: coarse)': {
      selectors: { '&&': { gap: config.space.S100, paddingInlineEnd: 0 } },
    },
  },
});
export const Details = style({ rowGap: 0 });
export const Line = style({
  minInlineSize: 0,
  selectors: { '&&': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
});
export const Context = style({ display: 'flex', maxInlineSize: '100%', whiteSpace: 'pre' });
export const Failed = style({ color: color.Critical.Main });
export const Actions = style({ flexShrink: 0, flexWrap: 'nowrap', gap: 0 });
const wide = '(min-width: 30rem)';
// A narrow bar keeps the icons and short texts, a wide one says the words.
export const Narrow = style({ '@container': { [wide]: { display: 'none' } } });
export const Wide = style({ display: 'none', '@container': { [wide]: { display: 'inline' } } });
