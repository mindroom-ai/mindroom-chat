import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const hairline = `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`;

export const Wrapper = style({ width: '100%', maxWidth: toRem(560), marginInline: 'auto' });

export const Card = style({
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  border: hairline,
  borderRadius: config.radii.R500,
  padding: config.space.S500,
  '@media': { 'screen and (max-width: 750px)': { padding: config.space.S400 } },
});

export const Badge = style({
  display: 'grid',
  placeItems: 'center',
  flexShrink: 0,
  padding: config.space.S200,
  borderRadius: config.radii.R300,
  backgroundColor: color.Background.Container,
  color: color.Primary.Main,
});

export const CommandBar = style({
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
  border: hairline,
  borderRadius: config.radii.R300,
  paddingBlock: config.space.S100,
  paddingInlineStart: config.space.S300,
  paddingInlineEnd: config.space.S100,
});

export const Command = style({ fontFamily: 'monospace', overflowWrap: 'anywhere' });

export const CopyStatus = style({
  selectors: { '&:not(:empty)': { marginBlockStart: config.space.S200 } },
});

export const Divider = style({ borderBlockStart: hairline });

export const Link = style({
  color: color.Primary.Main,
  textDecoration: 'none',
  selectors: {
    '&:hover': { textDecoration: 'underline' },
    '&:focus-visible': { outline: `${config.borderWidth.B600} solid ${color.Primary.Main}` },
  },
});
