import { globalStyle, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import * as s from '../schedules/roomSchedules.css';

export const TriggerCard = style({
  selectors: {
    '&&[data-highlighted="true"]': {
      borderColor: color.Primary.Main,
      backgroundColor: `color-mix(in srgb, ${color.Primary.Container} 45%, transparent)`,
    },
  },
});

export const TitleClamped = style({
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
});

export const Subtitle = style({ minWidth: 0 });
globalStyle(`${Subtitle} .${s.RowSubtitle}`, {
  display: 'block',
  whiteSpace: 'nowrap',
  textOverflow: 'ellipsis',
  overflow: 'hidden',
});
globalStyle(`${Subtitle} .${s.SubtitleDot}`, { marginInline: toRem(6) });
