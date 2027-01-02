import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { ReadingLayout } from '../messages/layout/layout.css';
import { corner } from '../ui/styles/corners';
import { composerGutter } from '../ui/styles/RoomOverlay.css';
import { THREAD_HEADER_BOTTOM_GAP } from '../ui/styles/threadHeaderSpacing';

export const Preview = style({
  selectors: { '&&': { backgroundColor: color.Surface.Container } },
  display: 'flex',
  flexDirection: 'column',
  overflow: 'clip',
});

export const Messages = style({
  flex: 1,
  minBlockSize: 0,
  overflow: 'clip',
  paddingInline: config.space.S400,
  // The remaining S400 is the message row and avatar's own top padding.
  paddingBlockStart: `calc(${THREAD_HEADER_BOTTOM_GAP} + ${config.space.S400})`,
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
    '&:first-child': { aspectRatio: '1', blockSize: 'auto', borderRadius: corner.control },
    '&:nth-child(n+3)': { gridColumn: '1 / -1' },
  },
});

export const Title = style({
  fontSize: config.fontSize.T300,
  lineHeight: config.lineHeight.T300,
  letterSpacing: config.letterSpacing.T300,
});
export const Composer = style({
  marginInline: composerGutter,
  blockSize: `max(48px, 1.625rem + ${config.lineHeight.T400})`,
});
