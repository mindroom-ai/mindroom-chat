import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';

const rail = `${toRem(2)} solid ${color.SurfaceVariant.ContainerLine}`;
export const QuoteRail = style({ paddingInlineStart: config.space.S200, borderInlineStart: rail });

// A quoted reply above a message: a thin bar, the sender, and one line of preview.
export const Reply = style([
  DefaultReset,
  QuoteRail,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S100,
    minBlockSize: config.lineHeight.T300,
    minWidth: 0,
    maxWidth: '100%',
    marginBlockEnd: config.space.S100,
    cursor: 'pointer',
    selectors: {
      'button&': {
        background: 'none',
        border: 'none',
        borderInlineStart: rail,
        textAlign: 'start',
        color: 'inherit',
        font: 'inherit',
      },
    },
  },
]);

// The preview takes the room left beside the sender and ends in an ellipsis.
export const ReplyContent = style({
  flex: '1 1 auto',
  minWidth: 0,
  overflow: 'hidden',
  whiteSpace: 'nowrap',
  textOverflow: 'ellipsis',
});
