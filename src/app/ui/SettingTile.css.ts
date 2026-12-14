import { style } from '@vanilla-extract/css';
import { Button as kitButton } from './kit/Button.css';
import { globalTouchTarget } from './styles/touchTarget';

/** A tile's trailing slot. A lone control there (a switch, a picker) is 44 px to a finger. */
export const After = style({});
globalTouchTarget(`${After} > button:only-child:not(.${kitButton.classNames.base})`, '22px');
