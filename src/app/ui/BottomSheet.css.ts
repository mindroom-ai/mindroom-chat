import { globalStyle, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

const edgeInset = toRem(10);
const leftInset = `max(${edgeInset}, env(safe-area-inset-left, 0px))`;
const rightInset = `max(${edgeInset}, env(safe-area-inset-right, 0px))`;
export const bottomInset = `max(${edgeInset}, env(safe-area-inset-bottom, 0px))`;

/** Insets the focus wrapper itself so the gutters remain part of the dismissable backdrop. */
export const SheetContainer = style({
  position: 'fixed',
  insetInlineStart: leftInset,
  insetInlineEnd: rightInset,
  insetBlockEnd: `calc(max(0px, 100% - var(--app-height, 100%) - var(--app-viewport-offset-top, 0px)) + ${bottomInset})`,
  display: 'flex',
  selectors: { '&:dir(rtl)': { insetInlineStart: rightInset, insetInlineEnd: leftInset } },
});

export const SheetBody = style({
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
});

// The card already clears the home indicator; footer content provides its own padding.
export const BodyAtEdge = style({ paddingBlockEnd: toRem(16) });
export const Footer = style({ flexShrink: 0 });

// The sheet's title lines up with the content under it; its close button keeps to the corner.
globalStyle(`${SheetContainer} header`, {
  gap: config.space.S300,
  paddingInlineStart: config.space.S400,
  paddingInlineEnd: config.space.S200,
});
