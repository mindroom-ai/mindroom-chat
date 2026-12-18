import { globalStyle, style } from '@vanilla-extract/css';
import { Button as kitButton, touchBlockReach, touchInlineReach } from './kit/Button.css';
import { SwitchControl } from './kit/Switch.css';
import { globalTouchTarget } from './styles/touchTarget';

/** A tile's trailing slot. */
export const After = style({});
const loneButton = `button:only-child:not(.${SwitchControl})`;
const kitBase = kitButton.classNames.base;

// Keep the 44px hit area inside the slot instead of letting it reach into adjacent rows.
// Switch already reserves that space itself, and groups own their own spacing.
globalStyle(`${After}:has(> ${loneButton})`, {
  '@media': {
    '(pointer: coarse)': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      minBlockSize: '44px',
      minInlineSize: '44px',
    },
  },
});
// Use the kit button's own hit layer; Folds buttons keep the slot's single hit layer.
globalStyle(`${After} > ${loneButton}.${kitBase}`, {
  '@media': {
    '(pointer: coarse)': { vars: { [touchBlockReach]: '22px', [touchInlineReach]: '22px' } },
  },
});
globalTouchTarget(`${After} > ${loneButton}:not(.${kitBase})`, '22px');

export const Main = style({ minInlineSize: 0, overflowWrap: 'anywhere' });

export const WrapAfter = style({ flexWrap: 'wrap' });
globalStyle(`${WrapAfter} > ${Main}`, {
  // Keep the longest word and the control on one line only if both fit. Once the picker
  // drops below, even an unbroken identifier can still wrap inside its full-width column.
  flexBasis: 'min-content',
  overflowWrap: 'break-word',
});
globalStyle(`${WrapAfter} > ${After}`, { marginInlineStart: 'auto', maxInlineSize: '100%' });
