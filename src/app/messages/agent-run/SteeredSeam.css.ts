import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { touchTarget } from '../../ui/styles/touchTarget';

const muted = `color-mix(in srgb, ${color.Surface.OnContainer} 66%, transparent)`;

export const Seam = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  marginBlock: toRem(6),
  color: color.Surface.OnContainer,
  fontSize: toRem(12),
  lineHeight: toRem(20),
  fontWeight: 500,
});

export const Icon = style({ color: color.Primary.Main, flex: 'none' });
export const Rule = style({
  flex: 1,
  minWidth: toRem(16),
  blockSize: toRem(1),
  background: color.Surface.ContainerLine,
});

export const Pencil = style([
  touchTarget('22px'),
  {
    selectors: {
      '&&': { inlineSize: toRem(20), blockSize: toRem(20), padding: 0, color: muted },
      '&&:is(:hover, :focus-visible, [aria-expanded="true"])': {
        color: color.Surface.OnContainer,
      },
    },
  },
]);

export const ModeMenu = style({
  selectors: { '&&': { inlineSize: `min(${toRem(288)}, calc(100vi - 2rem))`, padding: 0 } },
});
