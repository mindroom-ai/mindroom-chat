import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { Viewport } from '../ui/InsetScrollbar.css';
import { UploadBoardContainer } from './upload/UploadBoard.css';

export const Pane = style({
  display: 'flex',
  flexDirection: 'column',
  minBlockSize: 0,
  color: color.Surface.OnContainer,
});
export const FullPane = style({ flex: '1 1 auto' });
export const DockedPane = style({ maxBlockSize: '55dvh' });
export const RowPane = style({
  minBlockSize: 0,
  selectors: {
    // Override the shared upload surface's maxHeight independently of CSS load order.
    '&&': { maxBlockSize: '30dvh' },
    // The floating queue's status can wrap; leave room for it and Cancel above the scrollport.
    [`${UploadBoardContainer} > &&`]: { minBlockSize: config.size.X500 },
  },
});
export const ScrollableBody = style([
  Viewport,
  {
    flex: '0 1 auto',
    minBlockSize: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S200,
    padding: config.space.S400,
  },
]);
export const FullPaneBody = style({ flex: '1 1 auto' });
export const RowStatus = style({
  flexShrink: 0,
  paddingBlockStart: config.space.S200,
  paddingInline: config.space.S300,
});
export const Row = style({ paddingBlock: config.space.S200, paddingInline: config.space.S300 });

export const PaneFooter = style({
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
});
export const FullPaneFooter = style({
  paddingBlockEnd: `max(${config.space.S300}, env(safe-area-inset-bottom, 0px))`,
});
