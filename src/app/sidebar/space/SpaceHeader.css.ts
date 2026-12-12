import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { PairedTouchTarget } from '../../ui/styles/TouchTarget.css';

export const SpaceHeader = style({
  selectors: { '&&': { paddingInline: config.space.S200 } },
});

/** Keep all three trailing actions in one row, without shrinking their touch targets. */
export const SpaceHeaderAction = style([
  PairedTouchTarget,
  {
    '@media': {
      '(pointer: fine)': {
        selectors: { '&&': { inlineSize: toRem(28), paddingInline: 0 } },
      },
    },
  },
]);
