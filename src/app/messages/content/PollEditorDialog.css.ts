import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Label } from '../../ui/kit/Fields.css';
import { Segment as SegmentControl } from '../../ui/styles/Segmented.css';

export const Form = style({ display: 'grid', gap: config.space.S300 });
export const Fieldset = style({
  display: 'grid',
  gap: config.space.S200,
  minInlineSize: 0,
  border: 0,
  padding: 0,
  margin: 0,
});
export const Legend = style([Label, { padding: 0, marginBlockEnd: config.space.S100 }]);
export const Answers = style({ display: 'grid', gap: config.space.S200 });
export const AnswerRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto auto auto',
  alignItems: 'center',
  gap: config.space.S100,
});
// Blank answers rely on the inset edge to identify the field.
export const AnswerInput = style({
  selectors: {
    '&:not(:focus-within):has(> input:enabled)': {
      boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color.Surface.OnContainer} 85%, ${color.Surface.Container})`,
    },
  },
});
export const Segment = style([
  SegmentControl,
  {
    flex: 1,
    minInlineSize: 0,
    overflowWrap: 'anywhere',
    selectors: { '&&': { whiteSpace: 'normal', lineHeight: 1.35 } },
  },
]);
export const Note = style({
  color: color.Surface.OnContainer,
  fontSize: toRem(13),
  lineHeight: 1.45,
  margin: 0,
});
export const Error = style({
  margin: 0,
  backgroundColor: color.Critical.Container,
  color: color.Critical.OnContainer,
  padding: config.space.S200,
  borderRadius: config.radii.R300,
  fontSize: toRem(13),
});
