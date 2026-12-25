import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { ScrollableMenu } from '../../ui/ScrollableMenu.css';
import { touchTarget } from '../../ui/styles/touchTarget';

const muted = `color-mix(in srgb, ${color.Surface.OnContainer} 66%, transparent)`;

export const Seam = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  marginBlock: toRem(6),
  color: muted,
  fontSize: toRem(12),
  lineHeight: toRem(20),
});

export const Icon = style({ flex: 'none' });
export const Rule = style({
  flex: 1,
  minInlineSize: toRem(16),
  blockSize: toRem(1),
  background: `color-mix(in srgb, ${color.Surface.ContainerLine} 72%, transparent)`,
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

export const ModeMenu = style([
  ScrollableMenu,
  { inlineSize: `min(${toRem(288)}, calc(100vi - 2rem))` },
]);
