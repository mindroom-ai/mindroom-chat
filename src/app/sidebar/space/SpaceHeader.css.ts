import { globalStyle, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { BackTarget } from '../../ui/page/PhoneBackButton.css';
import { ListHeaderAction } from '../ListNavigation.css';

export const SpaceHeader = style({
  selectors: { '&&': { paddingInline: config.space.S200 } },
});

export const ShortcutContent = style({
  selectors: { '&&': { paddingInline: toRem(6) } },
});

/** Make room for the space title without shrinking the back button's touch target. */
globalStyle(`${SpaceHeader} .${BackTarget}`, {
  '@media': { '(pointer: fine)': { maxInlineSize: '2rem' } },
});

/** Keep all three trailing actions in one row, without shrinking their touch targets. */
export const SpaceHeaderAction = style([
  ListHeaderAction,
  {
    '@media': {
      '(pointer: fine)': {
        selectors: { '&&': { inlineSize: toRem(28), paddingInline: 0 } },
      },
    },
  },
]);
