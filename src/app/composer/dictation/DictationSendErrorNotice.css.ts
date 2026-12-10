import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { noticeCard, noticeCardOnPage } from '../../ui/noticeSlots.css';

export const Card = style({
  ...noticeCard,
  ...noticeCardOnPage,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  padding: config.space.S200,
  maxInlineSize: `min(100%, ${toRem(440)})`,
});

export const JumpButton = style({
  flex: '1 1 auto',
  minInlineSize: 0,
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  padding: config.space.S200,
  border: 'none',
  borderRadius: config.radii.R400,
  textAlign: 'start',
  cursor: 'pointer',
  // Opaque backgrounds keep both lines legible over whatever lies behind the glass card.
  color: color.Critical.OnContainer,
  backgroundColor: color.Critical.Container,
  selectors: {
    '&:hover': { backgroundColor: color.Critical.ContainerHover },
    '&:active': { backgroundColor: color.Critical.ContainerActive },
    '&:focus-visible': {
      outline: `${config.borderWidth.B600} solid ${color.Critical.OnContainer}`,
    },
  },
});

export const Copy = style({
  flex: 1,
  minInlineSize: 0,
  display: 'flex',
  flexDirection: 'column',
  overflowWrap: 'anywhere',
});

export const Destination = style({
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});
export const Control = style({ flexShrink: 0 });
// Mirror the SVG inside its box rather than over the adjacent dismiss button.
export const Chevron = style([Control, { transformOrigin: 'center' }]);
