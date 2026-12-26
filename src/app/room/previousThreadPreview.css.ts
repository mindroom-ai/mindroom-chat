import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { ReadingLayout } from '../messages/layout/layout.css';
import { roomArea } from '../ui/styles/roomArea.css';
import {
  THREAD_BANNER_BOTTOM_MARGIN,
  THREAD_HEADER_BOTTOM_GAP,
} from '../ui/styles/threadHeaderSpacing';

export const Preview = style({
  selectors: { '&&': { backgroundColor: color.Surface.Container } },
  containerName: roomArea,
  containerType: 'size',
  display: 'flex',
  flexDirection: 'column',
  overflow: 'clip',
});

export const Messages = style({
  flex: 1,
  minBlockSize: 0,
  overflow: 'clip',
  paddingInline: config.space.S400,
  // The remaining S200 is the message row and avatar's own top padding.
  paddingBlockStart: `calc(${THREAD_HEADER_BOTTOM_GAP} + ${THREAD_BANNER_BOTTOM_MARGIN} + ${config.space.S200})`,
});
export const Message = style([
  ReadingLayout,
  { columnGap: config.space.S300, marginBlockEnd: config.space.S500 },
]);
export const Mark = style({
  background: color.SurfaceVariant.Container,
  blockSize: '0.55rem',
  borderRadius: config.radii.Pill,
  selectors: {
    '&:first-child': { aspectRatio: '1', blockSize: 'auto', borderRadius: config.radii.R400 },
    '&:nth-child(n+3)': { gridColumn: '1 / -1' },
  },
});
