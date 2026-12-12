import { style } from '@vanilla-extract/css';
import { color, config } from 'folds';

const { space, radii } = config;
export const Filters = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: space.S100,
  paddingBlock: space.S200,
  paddingInline: space.S300,
});
export const CancellationFeedback = style({
  paddingBlock: space.S200,
  paddingInline: space.S300,
});
export const Row = style({ display: 'flex', flexDirection: 'column', rowGap: space.S200 });
export const Meta = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: space.S200,
});
export const Overdue = style({
  paddingInline: space.S200,
  borderRadius: radii.Pill,
  backgroundColor: color.Warning.Container,
  color: color.Warning.OnContainer,
});
export const Note = style({ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' });
