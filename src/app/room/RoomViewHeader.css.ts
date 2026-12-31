import { style } from '@vanilla-extract/css';
import { DefaultReset } from 'folds';
import { touchTarget } from '../ui/styles/touchTarget';

export const HeaderRoomLink = style([
  {
    display: 'block',
    color: 'inherit',
    textDecoration: 'none',
    selectors: { '&:hover, &:focus-visible': { textDecoration: 'underline' } },
  },
  touchTarget('22px'),
]);

/** The topic line under a room's name: a plain button that opens the whole topic. */
export const HeaderTopic = style([
  DefaultReset,
  {
    display: 'flex',
    minWidth: 0,
    maxWidth: '100%',
    padding: 0,
    border: 0,
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    ':focus-visible': { outlineOffset: 2 },
  },
  // Grow over a static title, but not over the room link.
  touchTarget('22px'),
  touchTarget('22px', `h1:has(> ${HeaderRoomLink}) + `, { blockStartReach: '0px' }),
]);

/** A header button, 40 px with 4 px between them: 44 by 44 px to a finger. */
export const HeaderActionButton = style(touchTarget('2px'));
