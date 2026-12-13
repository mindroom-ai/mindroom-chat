import { style } from '@vanilla-extract/css';
import { toRem } from 'folds';

/** The hour and minute pickers keep their width; the period picker sits after them. */
export const TimePicker = style({ flexGrow: 0, flexBasis: toRem(76) });
