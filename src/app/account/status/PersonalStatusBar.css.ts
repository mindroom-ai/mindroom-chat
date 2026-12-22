import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { glassOutline, glassSurface } from '../../ui/styles/Glass.css';

export const Bar = style([
  glassSurface({ variant: 'SurfaceVariant' }),
  glassOutline,
  {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: `${config.space.S100} ${config.space.S200}`,
    position: 'relative',
    flexShrink: 0,
    marginInline: config.space.S300,
    marginBlock: config.space.S100,
    paddingInline: `${config.space.S300} ${config.space.S100}`,
    paddingBlock: config.space.S100,
    borderRadius: corner.composer,
    color: color.SurfaceVariant.OnContainer,
  },
]);
// The buttons move to a line of their own instead of squeezing the sentence.
export const Sentence = style({
  flex: `1 1 ${toRem(240)}`,
  minInlineSize: 0,
  paddingBlock: config.space.S100,
  overflowWrap: 'anywhere',
});
export const Failed = style({ display: 'block', color: color.Critical.Main });
export const Actions = style({
  display: 'flex',
  gap: config.space.S100,
  marginInlineStart: 'auto',
});
