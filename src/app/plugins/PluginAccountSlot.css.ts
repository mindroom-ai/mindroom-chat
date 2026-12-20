import { style } from '@vanilla-extract/css';

export const AvatarBadge = style({
  position: 'absolute',
  insetInlineEnd: '0.125rem',
  insetBlockEnd: '0.125rem',
  display: 'flex',
  pointerEvents: 'none',
});

export const BadgedAvatar = style({
  selectors: { [`&:has(> ${AvatarBadge})`]: { position: 'relative' } },
});
