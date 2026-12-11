import { style } from '@vanilla-extract/css';
import { config } from 'folds';
import { Viewport } from '../ui/InsetScrollbar.css';

export const Pane = style({
  display: 'flex',
  flexDirection: 'column',
  minBlockSize: 0,
});
export const DockedPane = style({ maxBlockSize: '55dvh' });
export const ScrollableBody = style([
  Viewport,
  {
    flex: '0 1 auto',
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S200,
    padding: config.space.S400,
  },
]);
export const Row = style({ paddingBlock: config.space.S200, maxBlockSize: '30dvh' });
