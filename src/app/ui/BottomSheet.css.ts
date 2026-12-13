import { globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';
import { glassTopRim } from './styles/Glass.css';

/** Pins the sheet to the bottom edge of the screen. */
export const SheetContainer = style({
  position: 'fixed',
  insetInline: 0,
  insetBlockEnd:
    'max(0px, calc(100% - var(--app-height, 100%) - var(--app-viewport-offset-top, 0px)))',
  display: 'flex',
  justifyContent: 'center',
});

export const SheetModal = style([glassTopRim]);

export const SheetBody = style({
  display: 'flex',
  flexDirection: 'column',
  minHeight: 0,
  paddingBlockEnd: config.space.S200,
});

// The last piece of chrome clears the home indicator, whether or not there is a footer.
const homeInset = 'env(safe-area-inset-bottom, 0px)';
export const BodyAtEdge = style({ paddingBlockEnd: `calc(${config.space.S200} + ${homeInset})` });
export const Footer = style({ flexShrink: 0, paddingBlockEnd: homeInset });

// The sheet's title lines up with the content under it; its close button keeps to the corner.
globalStyle(`${SheetContainer} header`, {
  gap: config.space.S300,
  paddingInlineStart: config.space.S400,
  paddingInlineEnd: config.space.S200,
});
