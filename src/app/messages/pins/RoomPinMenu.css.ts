import { style } from '@vanilla-extract/css';
import { DefaultReset, color, config } from 'folds';
import { menuItemRadius } from '../../ui/glass/Surface.css';

/** One pinned message: its sender row above its content; a click on it opens the message. */
export const PinnedEntry = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S100,
    minInlineSize: 0,
    paddingBlock: config.space.S200,
    paddingInline: config.space.S200,
    borderRadius: menuItemRadius,
    overflowWrap: 'anywhere',
    cursor: 'pointer',
    '@media': {
      '(hover: hover)': {
        selectors: { '&:hover': { backgroundColor: color.Surface.ContainerHover } },
      },
    },
  },
]);

/** The sender's avatar and name and the send time, as the button that opens the message. */
export const PinnedJump = style({
  flexGrow: 1,
  minInlineSize: 0,
  selectors: {
    // Fit the sender and time beside Unpin, rather than taking a full fixed-height menu row.
    '&&': {
      width: 'auto',
      height: 'auto',
      gap: config.space.S200,
      padding: config.space.S100,
      borderRadius: config.radii.R300,
      color: 'inherit',
      textAlign: 'inherit',
    },
    // The entire pin entry owns the hover surface, not just its jump control.
    '&&:is(:hover, :focus-visible, :active)': { backgroundColor: 'transparent' },
    // The keyboard ring, drawn inside so the scroll area does not clip it.
    '&&:focus-visible': {
      outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
      outlineOffset: `calc(-1 * ${config.borderWidth.B600})`,
    },
  },
});
