import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { quietMarkerTrigger } from './quietMarker.css';

export { MarkerStack as Marker } from './quietMarker.css';

// The pending model change is a status span, not an interactive trigger.
export const Trigger = quietMarkerTrigger({ layout: 'wrap', canBeStatic: true });

export const Title = style({
  flex: 'none',
});

// What the change chose: the line's one piece of news, so it carries the weight.
export const Model = style({
  minWidth: 0,
  fontWeight: config.fontWeight.W600,
  overflowWrap: 'anywhere',
});

// Who, when and what it covers, under the line and tied to it by a rule at its start.
export const Panel = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(2),
  marginBlockStart: config.space.S100,
  paddingBlock: toRem(2),
  paddingInlineStart: config.space.S200,
  borderInlineStart: `${config.borderWidth.B600} solid ${color.SurfaceVariant.ContainerLine}`,
  minWidth: 0,
  overflowWrap: 'anywhere',
});
