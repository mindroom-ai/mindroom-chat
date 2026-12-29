import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { ButtonFace } from '../../ui/kit/Button.css';
import { corner } from '../../ui/styles/corners';
import { glassSurface } from '../../ui/styles/Glass.css';
import { COMPACT_SETTINGS } from '../../ui/settings/scopeLabel.css';

/** Align the trailing pickers while letting the tile wrap beside long localized labels. */
export const AppearanceChoice = style([
  glassSurface({ level: 'control', variant: 'SurfaceVariant' }),
  {
    selectors: {
      // Keep the button's outline, including on opaque glass, without drawing a second rim.
      '&&::before': { display: 'none' },
      '&&': {
        maxInlineSize: '100%',
        minBlockSize: toRem(36),
        borderRadius: corner.field,
        justifyContent: 'space-between',
        color: color.SurfaceVariant.OnContainer,
      },
    },
    '@media': {
      '(pointer: coarse)': {
        // Do not let the glass decoration scale or blur a real hit cell.
        selectors: {
          '&&&&': { scale: 'none', backdropFilter: 'none', WebkitBackdropFilter: 'none' },
        },
      },
      [`not all and ${COMPACT_SETTINGS}`]: {
        // The wide minimum exceeds 44px throughout Page Zoom and must beat the coarse root rule.
        selectors: { '&&&&&': { minInlineSize: `min(${toRem(160)}, 25vi)` } },
      },
    },
  },
]);
globalStyle(`${AppearanceChoice} > ${ButtonFace}`, {
  '@media': { '(pointer: coarse)': { inlineSize: '100%', justifyContent: 'space-between' } },
});

export const BlurControls = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) 6ch auto',
  alignItems: 'center',
  gap: config.space.S200,
  inlineSize: toRem(288),
  maxInlineSize: '100%',
});

export const BlurPercentage = style({
  fontSize: toRem(13),
  fontVariantNumeric: 'tabular-nums',
  textAlign: 'end',
  whiteSpace: 'nowrap',
});
