import { globalStyle, style } from '@vanilla-extract/css';
import { config } from 'folds';
import { MOBILE_MAX_WIDTH } from '../../lib/screenBreakpoints';

export const COMPACT_SETTINGS = `(max-width: ${MOBILE_MAX_WIDTH}px)`;

export const ScopedHeading = style({
  display: 'flex',
  alignItems: 'baseline',
  flexWrap: 'wrap',
  gap: `${config.space.S100} ${config.space.S300}`,
  '@media': { [COMPACT_SETTINGS]: { flexDirection: 'column', alignItems: 'flex-start' } },
});

// The icon and label follow the description inline if they fit. If the whole line is too
// narrow, wrap the words beside the icon instead of spilling into the tile's trailing control.
export const ScopeLabel = style({
  display: 'inline-flex',
  alignItems: 'flex-start',
  gap: config.space.S100,
  maxInlineSize: '100%',
  verticalAlign: 'bottom',
  overflowWrap: 'anywhere',
});
globalStyle(`${ScopeLabel} > svg`, {
  flexShrink: 0,
  marginBlockStart: `calc((${config.lineHeight.T200} - ${config.size.X50}) / 2)`,
});
globalStyle(`${ScopedHeading} > ${ScopeLabel}`, {
  fontWeight: config.fontWeight.W400,
  opacity: config.opacity.P400,
});

/** A setting's description line; a tile with neither a description nor a scope shows none. */
export const ScopeLine = style({ selectors: { '&:empty': { display: 'none' } } });

// The gap after the description wraps away with it: a margin before the scope would indent the
// scope on a line of its own.
globalStyle(`${ScopeLine} > :first-child:not(:last-child)`, {
  marginInlineEnd: config.space.S300,
});
