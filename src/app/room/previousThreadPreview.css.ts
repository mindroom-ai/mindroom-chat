import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { corner } from '../ui/styles/corners';
import { roomArea } from '../ui/styles/roomArea.css';

export const Preview = style({
  selectors: { '&&': { backgroundColor: color.Surface.Container } },
  containerName: roomArea,
  containerType: 'size',
  overflow: 'clip',
  display: 'flex',
  flexDirection: 'column',
});

export const Header = style({
  padding: config.space.S400,
  color: color.Surface.OnContainer,
  borderBlockEnd: `1px solid ${color.Surface.ContainerLine}`,
  fontWeight: 600,
  textOverflow: 'ellipsis',
  overflow: 'hidden',
  whiteSpace: 'nowrap',
});

export const Messages = style({
  flex: 1,
  minBlockSize: 0,
  overflow: 'clip',
  padding: config.space.S400,
});
const placeholder = `linear-gradient(${color.SurfaceVariant.Container}, ${color.SurfaceVariant.Container})`;
export const Message = style({
  blockSize: '3rem',
  marginBlockEnd: config.space.S300,
  // The name and two text lines sit on the inline-start side beside the avatar.
  vars: { '--preview-start': 'left' },
  selectors: { '&:dir(rtl)': { vars: { '--preview-start': 'right' } } },
  background: [
    `radial-gradient(circle closest-side, ${color.SurfaceVariant.Container} 98%, transparent) var(--preview-start) top / 2rem 2rem no-repeat`,
    ...['24%', '78%', '52%'].map(
      (width, index) =>
        `${placeholder} var(--preview-start) 2.75rem top ${index * 0.85}rem / ${width} 0.5rem no-repeat`
    ),
  ].join(', '),
});

export const Composer = style({
  flexShrink: 0,
  maxBlockSize: `max(48px, calc(1.625rem + ${config.lineHeight.T400}))`,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: corner.composer,
});
