import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../ui/styles/corners';
import { glassSurface } from '../ui/styles/Glass.css';
import { SectionBody, SectionMeta } from './ThreadApprovals.css';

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
    borderRadius: corner.card,
  },
]);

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

// The card's details stack in a column; when a request time is present, it continues the
// metadata's line while every other detail still takes a full line.
export const DetailsWithTime = style({
  selectors: {
    [`${SectionBody}&`]: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 0 },
  },
});
globalStyle(`${DetailsWithTime} > :not(${SectionMeta}):not(${MetaDot})`, { flexBasis: '100%' });

/** Explains what a timed auto-approval would cover. */
export const Scope = style({
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  backgroundColor: `color-mix(in srgb, ${color.Surface.Container} 70%, transparent)`,
  borderRadius: config.radii.R300,
});
