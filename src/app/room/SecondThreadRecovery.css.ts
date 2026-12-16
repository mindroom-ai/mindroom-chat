import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { STRIP_WIDTH } from '../ui/panels/PanelFrame.css';

export const Recovery = style({
  flex: `0 0 ${STRIP_WIDTH}px`,
  minBlockSize: 0,
  paddingBlock: config.space.S200,
  borderRadius: config.radii.R400,
  backgroundColor: color.Surface.Container,
});

export const Open = style({
  flex: '0 1 auto',
  blockSize: 'auto',
  minBlockSize: 0,
  inlineSize: '100%',
});
