import { style } from '@vanilla-extract/css';
import { toRem } from 'folds';
import { AvatarBadgeFace } from '../ui/AvatarBadge.css';

export const AvatarBadge = style([
  AvatarBadgeFace,
  {
    insetInlineEnd: toRem(-6),
    insetBlockEnd: toRem(-6),
    display: 'flex',
    alignItems: 'center',
    padding: toRem(1),
    gap: toRem(2),
    selectors: { '&:empty': { display: 'none' } },
  },
]);

// AvatarImage and AvatarFallback inherit the avatar's radius, so its artwork keeps its clip.
// Only a slot with rendered content can lift the outer clip and overhang that artwork.
export const BadgedAvatar = style({
  selectors: {
    [`&:has(> ${AvatarBadge}:not(:empty))`]: { position: 'relative', overflow: 'visible' },
  },
});
