import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { glassSurface } from '../../ui/styles/Glass.css';

export const ThreadSummaryCard = style([
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  {
    alignSelf: 'flex-start',
    width: 'fit-content',
    minWidth: 0,
    maxWidth: `min(100%, ${toRem(420)})`,
    padding: `${toRem(10)} ${toRem(14)}`,
    borderRadius: corner.card,
    color: color.SurfaceVariant.OnContainer,
  },
]);

export const ThreadSummaryHeader = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: `${toRem(4)} ${config.space.S200}`,
});

export const ThreadSummaryLabel = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '0.3rem',
  minWidth: 0,
  opacity: 0.72,
});

export const ThreadSummaryBody = style({
  minWidth: 0,
  margin: 0,
  fontSize: toRem(15),
  fontWeight: 500,
  lineHeight: toRem(22),
});
