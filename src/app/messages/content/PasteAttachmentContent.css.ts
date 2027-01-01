import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { glassOutline, glassSurface } from '../../ui/styles/Glass.css';

export const Card = style([
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  {
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S200,
    maxWidth: 'min(100%, 28rem)',
    padding: `${config.space.S300} ${toRem(14)}`,
    borderRadius: corner.composer,
    color: color.SurfaceVariant.OnContainer,
    boxSizing: 'border-box',
  },
]);

export const Outlined = glassOutline;

export const Header = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'baseline',
  gap: config.space.S200,
  minWidth: 0,
});

export const Title = style({
  fontWeight: config.fontWeight.W600,
});

export const Meta = style({
  opacity: 0.72,
});

export const FileName = style({
  flex: '1 1 auto',
  minWidth: toRem(120),
  maxWidth: toRem(220),
  opacity: 0.72,
});

export const Details = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: `${toRem(4)} ${config.space.S200}`,
  minWidth: 0,
});

export const Actions = style({
  display: 'flex',
  flexShrink: 0,
  gap: config.space.S100,
  marginInlineStart: 'auto',
});

globalStyle(`${Actions} > button`, {
  width: 'auto',
});
