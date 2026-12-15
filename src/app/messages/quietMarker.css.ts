import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const MarkerStack = style({
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-start',
  minWidth: 0,
});

export const focusRing = {
  outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
  outlineOffset: toRem(1),
};

type TriggerOptions = {
  layout: 'inline' | 'bounded' | 'wrap';
  highContrast?: boolean;
  canBeStatic?: boolean;
};

const quietMarkerTrigger = ({ layout, highContrast, canBeStatic }: TriggerOptions) => {
  const hover = canBeStatic ? '&:is(button):hover' : '&:hover';
  const trigger = style({
    display: 'inline-flex',
    alignItems: 'center',
    ...(layout === 'wrap'
      ? { flexWrap: 'wrap', columnGap: config.space.S200, rowGap: 0 }
      : { gap: '0.3rem' }),
    minInlineSize: 0,
    // The start margin pulls the trigger past the line's start; it can still reach its end.
    ...(layout !== 'inline' && { maxInlineSize: `calc(100% + ${config.space.S100})` }),
    border: 0,
    borderRadius: config.radii.R300,
    paddingBlock: toRem(1),
    paddingInline: config.space.S100,
    marginInlineStart: `calc(-1 * ${config.space.S100})`,
    background: 'transparent',
    color: 'inherit',
    textAlign: 'start',
    transition: 'opacity 120ms ease, color 120ms ease, background-color 120ms ease',
    opacity: highContrast ? config.opacity.P400 : config.opacity.P300,
    font: 'inherit',
    ...(!canBeStatic && { cursor: 'pointer' }),
    selectors: {
      ...(canBeStatic && { '&:is(button)': { cursor: 'pointer' } }),
      [`${hover}, &:focus-visible, &[aria-expanded="true"]`]: {
        opacity: 1,
        color: highContrast ? color.Primary.OnContainer : color.Primary.Main,
        background: color.Primary.Container,
      },
      '&:focus-visible': focusRing,
    },
  });

  // Keep icons at full size when bounded labels are shortened or words wrap beside them.
  if (layout !== 'inline') globalStyle(`${trigger} > svg`, { flexShrink: 0 });
  return trigger;
};

export const InlineTrigger = quietMarkerTrigger({ layout: 'inline' });
export const BoundedTrigger = quietMarkerTrigger({ layout: 'bounded' });
// The pending model change is a status span, not an interactive trigger.
export const WrappingTrigger = quietMarkerTrigger({ layout: 'wrap', canBeStatic: true });
export const HighContrastTrigger = quietMarkerTrigger({ layout: 'wrap', highContrast: true });
