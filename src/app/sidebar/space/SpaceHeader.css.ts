import { createContainer, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { MOBILE_MAX_WIDTH } from '../../lib/screenBreakpoints';
import { navItemMinBlockSize } from '../../ui/nav/NavItem.css';
import { BackTarget } from '../../ui/page/PhoneBackButton.css';
import { LoneTouchTarget, PairedTouchTarget } from '../../ui/styles/TouchTarget.css';
import { ListHeaderActionIdle } from '../ListNavigation.css';

export const SpaceHeader = style({
  selectors: { '&&': { paddingInline: config.space.S200 } },
});

export const ShortcutRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) 1px minmax(0, 1fr)',
  columnGap: config.space.S100,
  selectors: {
    '&::before': {
      content: '""',
      gridArea: '1 / 2',
      alignSelf: 'center',
      blockSize: toRem(16),
      borderInlineStart: `1px solid ${color.Background.ContainerLine}`,
    },
  },
});

const shortcut = createContainer();
// A 70px label, 14px icon, 4px gap and two 6px insets need a 100px cell at default zoom.
const narrowShortcut = `${shortcut} (inline-size < ${toRem(100)})`;
const touchShortcuts = `(max-width: ${MOBILE_MAX_WIDTH}px), (pointer: coarse)`;
const shortcutHitInset = `max(0px, calc((44px - ${navItemMinBlockSize}) / 2))`;

export const ShortcutItem = style({
  containerName: shortcut,
  containerType: 'inline-size',
  // Let each link fill its target even if the neighbouring label wraps.
  selectors: { '&&': { alignItems: 'stretch', minBlockSize: toRem(32) } },
  '@media': {
    [touchShortcuts]: {
      selectors: {
        '&&': { minBlockSize: navItemMinBlockSize, marginBlock: shortcutHitInset },
        '&&:active': { backgroundColor: 'var(--nav-item-active)' },
      },
    },
  },
});

// Extend the link into the unpainted margins. The padding keeps wrapped labels inside the fill.
globalStyle(`${ShortcutItem} > a`, {
  '@media': {
    [touchShortcuts]: {
      minBlockSize: '44px',
      marginBlock: `calc(-1 * ${shortcutHitInset})`,
      paddingBlock: shortcutHitInset,
    },
  },
});

export const ShortcutContent = style({
  justifyContent: 'center',
  textAlign: 'center',
  overflowWrap: 'anywhere',
  selectors: {
    '&&': {
      minBlockSize: 0,
      gap: config.space.S100,
      paddingBlock: config.space.S100,
      paddingInline: toRem(6),
    },
  },
  '@container': {
    [narrowShortcut]: { selectors: { '&&': { paddingInline: config.space.S100 } } },
  },
});

export const ShortcutIcon = style({
  '@container': { [narrowShortcut]: { display: 'none' } },
});

/** Make room for the space title without shrinking the back button's touch target. */
globalStyle(`${SpaceHeader} .${BackTarget}`, {
  '@media': { '(pointer: fine)': { maxInlineSize: '2rem' } },
});

/** Keep the actions compact without shrinking their coarse-pointer touch targets. */
const SpaceHeaderActionLayout = style({
  '@media': {
    '(pointer: fine)': {
      selectors: { '&&': { inlineSize: toRem(28), paddingInline: 0 } },
    },
  },
});

export const SpaceHeaderPairedAction = style([
  PairedTouchTarget,
  ListHeaderActionIdle,
  SpaceHeaderActionLayout,
]);
export const SpaceHeaderLoneAction = style([
  LoneTouchTarget,
  ListHeaderActionIdle,
  SpaceHeaderActionLayout,
]);
