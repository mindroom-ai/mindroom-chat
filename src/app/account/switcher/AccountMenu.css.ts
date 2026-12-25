import { createVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Label } from '../../ui/MenuEntry.css';
import { ScrollableMenuRows } from '../../ui/ScrollableMenu.css';

// A phone or a touch screen gets finger-sized rows; a mouse gets a compact menu.
const touch = '(max-width: 480px), (pointer: coarse)';
const iconColumn = createVar();
const headerAvatar = createVar();
const rowBlockSize = createVar();
const rowGap = createVar();
const rowPadding = createVar();
const rowInset = createVar();
const menuPadding = createVar();
const sectionPadding = createVar();

export const MenuSurface = style({
  vars: {
    [iconColumn]: toRem(28),
    [headerAvatar]: toRem(40),
    [rowBlockSize]: toRem(34),
    [rowGap]: config.space.S200,
    [rowPadding]: toRem(4),
    [rowInset]: toRem(8),
    [menuPadding]: toRem(6),
    [sectionPadding]: toRem(6),
  },
  inlineSize: toRem(272),
  maxInlineSize: 'calc(100vw - 5rem)',
  display: 'flex',
  flexDirection: 'column',
  '@media': {
    [touch]: {
      vars: {
        [iconColumn]: toRem(32),
        [headerAvatar]: toRem(48),
        [rowBlockSize]: toRem(44),
        [rowGap]: config.space.S300,
        [rowPadding]: toRem(6),
        [rowInset]: toRem(10),
        [menuPadding]: config.space.S200,
        [sectionPadding]: toRem(10),
      },
      inlineSize: toRem(296),
    },
  },
});

export const MenuBody = style([
  ScrollableMenuRows,
  {
    padding: menuPadding,
    // An item scrolled into view keeps room for its focus ring.
    scrollPaddingBlock: toRem(6),
  },
]);

export const Identity = style({
  display: 'flex',
  alignItems: 'center',
  gap: rowGap,
  paddingBlock: sectionPadding,
  paddingInline: rowInset,
  marginBlockEnd: config.space.S100,
});

export const HeaderName = style({
  selectors: {
    '&&': { fontSize: toRem(17), fontWeight: config.fontWeight.W600, lineHeight: 1.3 },
  },
});

export const Avatar = style({
  selectors: { '&&': { inlineSize: iconColumn, blockSize: iconColumn } },
});
export const HeaderAvatar = style({
  selectors: { '&&': { inlineSize: headerAvatar, blockSize: headerAvatar } },
});

export const Row = style({
  selectors: {
    '&&&': {
      blockSize: 'auto',
      minBlockSize: rowBlockSize,
      gap: rowGap,
      paddingBlock: rowPadding,
      paddingInline: rowInset,
    },
  },
});

globalStyle(`${Row} .${Label}`, {
  minInlineSize: 0,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
});

export const LeadingIcon = style({
  flexShrink: 0,
  opacity: config.opacity.P400,
  selectors: { '&&': { inlineSize: iconColumn } },
});

export const TrailingIcon = style({ flexShrink: 0, opacity: config.opacity.P300 });

export const TextColumn = style({
  flexGrow: 1,
  minInlineSize: 0,
  textAlign: 'start',
  overflowWrap: 'anywhere',
});

export const StatusRow = style([Row, { selectors: { '&&&': { paddingBlock: sectionPadding } } }]);
export const Divider = style({ marginBlock: rowPadding, opacity: config.opacity.P300 });

export const SignOutRow = style([
  Row,
  { selectors: { '&&:not(:hover, :focus-visible, :active)': { color: color.Critical.Main } } },
]);
globalStyle(`${SignOutRow} .${LeadingIcon}`, { opacity: 1 });

// Touch has no keyboard for the shortcut's keys.
globalStyle(`${Row} kbd[data-keys]`, {
  '@media': { [touch]: { display: 'none' } },
});
