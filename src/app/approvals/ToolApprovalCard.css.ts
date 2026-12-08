import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { glassSurface } from '../ui/styles/Glass.css';

/**
 * An `io.mindroom.tool_approval` request rendered in the timeline: the same glass card as
 * the thread summary and approval groups, its rim lit at the top and bottom.
 */
export const Card = style([
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  {
    minWidth: 0,
    maxWidth: `min(100%, ${toRem(520)})`,
    paddingBlock: config.space.S300,
    paddingInline: config.space.S300,
    color: color.SurfaceVariant.OnContainer,
    borderRadius: config.radii.R400,
  },
]);

// Keep the request time beside the metadata without changing the flow of the card's details.
export const MetaRow = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  rowGap: 'inherit',
});

/** Relative request time, set off from the metadata before it by a dot. */
export const MetaDot = style({
  opacity: 0.7,
  selectors: {
    '&::before': {
      content: '"·"',
      marginInline: config.space.S100,
    },
  },
});

/** Explains what a timed auto-approval would cover. */
export const Scope = style({
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  backgroundColor: `color-mix(in srgb, ${color.Surface.Container} 70%, transparent)`,
  borderRadius: config.radii.R300,
});
