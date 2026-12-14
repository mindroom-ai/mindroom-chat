import { globalStyle, style } from '@vanilla-extract/css';
import { Button as kitButton } from './kit/Button.css';
import { globalTouchTarget } from './styles/touchTarget';

/** A tile's trailing slot. A lone control there (a switch, a picker) is 44 px to a finger. */
export const After = style({});
globalTouchTarget(`${After} > button:only-child:not(.${kitButton.classNames.base})`, '22px');

export const Main = style({ minInlineSize: 0, overflowWrap: 'anywhere' });

export const WrapAfter = style({ flexWrap: 'wrap' });
globalStyle(`${WrapAfter} > ${Main}`, {
  // Keep the longest word and the control on one line only if both fit. Once the picker
  // drops below, even an unbroken identifier can still wrap inside its full-width column.
  flexBasis: 'min-content',
  overflowWrap: 'break-word',
});
globalStyle(`${WrapAfter} > ${After}`, { marginInlineStart: 'auto', maxInlineSize: '100%' });
