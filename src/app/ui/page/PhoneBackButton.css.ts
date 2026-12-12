import { style } from '@vanilla-extract/css';
import { toRem } from 'folds';
import { touchTarget } from '../styles/touchTarget';

/** The back chevron's 44 px square takes taps in its rounded corners too. */
export const BackTarget = style([touchTarget(toRem(2)), { inlineSize: toRem(44) }]);

/** In a list header, give the title unused space around the chevron on desktop. */
export const ListBackTarget = style([
  BackTarget,
  { '@media': { '(pointer: fine)': { inlineSize: toRem(32) } } },
]);
