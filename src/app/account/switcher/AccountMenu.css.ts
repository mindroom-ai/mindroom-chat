import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Label } from '../../ui/MenuEntry.css';
import { ScrollableMenuRows } from '../../ui/ScrollableMenu.css';

export const MenuSurface = style({
  inlineSize: toRem(296),
  maxInlineSize: 'calc(100vw - 5rem)',
  display: 'flex',
  flexDirection: 'column',
});

export const MenuBody = style([
  ScrollableMenuRows,
  {
    padding: config.space.S200,
    // An item scrolled into view keeps room for its focus ring.
    scrollPaddingBlock: toRem(6),
  },
]);

export const Identity = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  padding: toRem(10),
  marginBlockEnd: config.space.S100,
});

export const HeaderName = style({
  selectors: {
    '&&': { fontSize: toRem(17), fontWeight: config.fontWeight.W600, lineHeight: 1.3 },
  },
});

const iconColumn = toRem(32);
export const Avatar = style({
  selectors: { '&&': { inlineSize: iconColumn, blockSize: iconColumn } },
});
export const HeaderAvatar = style({
  selectors: { '&&': { inlineSize: toRem(48), blockSize: toRem(48) } },
});

export const Row = style({
  selectors: {
    '&&&': {
      blockSize: 'auto',
      minBlockSize: toRem(44),
      gap: config.space.S300,
      paddingBlock: toRem(6),
      paddingInline: toRem(10),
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

export const StatusRow = style([Row, { selectors: { '&&&': { paddingBlock: toRem(10) } } }]);
export const Divider = style({ marginBlock: toRem(6), opacity: config.opacity.P300 });

export const SignOutRow = style([
  Row,
  { selectors: { '&&:not(:hover, :focus-visible, :active)': { color: color.Critical.Main } } },
]);
globalStyle(`${SignOutRow} .${LeadingIcon}`, { opacity: 1 });

// A phone or a touch screen has no keyboard for the shortcut's keys.
globalStyle(`${Row} kbd[data-keys]`, {
  '@media': { '(max-width: 480px), (pointer: coarse)': { display: 'none' } },
});
