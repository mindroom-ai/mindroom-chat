import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config, toRem } from 'folds';
import { MOBILE_MAX_WIDTH } from '../../lib/screenBreakpoints';
import { MESSAGE_AVATAR_WIDTH_PX, MESSAGE_LAYOUT_GAP_SPACE_KEY } from '../layout/config';
import { QuoteRail } from '../reply/Reply.css';

const phone = `(max-width: ${MOBILE_MAX_WIDTH}px)`;
export const Card = style([
  DefaultReset,
  {
    display: 'grid',
    gridTemplateColumns: `${toRem(MESSAGE_AVATAR_WIDTH_PX)} minmax(0, 1fr)`,
    alignContent: 'center',
    columnGap: config.space[MESSAGE_LAYOUT_GAP_SPACE_KEY],
    rowGap: config.space.S100,
    inlineSize: '100%',
    minBlockSize: '44px',
    padding: `${config.space.S100} ${config.space.S400}`,
    border: 0,
    borderRadius: config.radii.R400,
    background: 'transparent',
    color: color.Surface.OnContainer,
    textAlign: 'start',
    selectors: {
      '&:not([aria-disabled="true"])': { cursor: 'pointer' },
      '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: '-2px' },
    },
    '@media': {
      '(hover: hover)': {
        selectors: {
          '&:not([aria-disabled="true"]):hover': { background: color.Surface.ContainerHover },
        },
      },
      [phone]: { gridTemplateColumns: 'auto minmax(0, 1fr)', columnGap: config.space.S200 },
    },
  },
]);

export const Pin = style({
  gridArea: '1 / 1',
  justifySelf: 'center',
  alignSelf: 'center',
  color: color.SurfaceVariant.OnContainer,
});
export const Meta = style({
  gridColumn: '2',
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
});
export const Stamp = style({ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' });
export const Quote = style([
  QuoteRail,
  {
    gridColumn: '2',
    display: 'flex',
    gap: config.space.S100,
    minInlineSize: 0,
    '@media': { [phone]: { gridColumn: '1 / -1' } },
  },
]);
export const Author = style({ flexShrink: 0, maxInlineSize: '40%', fontWeight: 600 });
