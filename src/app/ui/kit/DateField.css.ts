import { style } from '@vanilla-extract/css';
import { config } from 'folds';
import { ScrollableMenuRows } from '../ScrollableMenu.css';

export const Input = style({ inlineSize: '100%', maxInlineSize: '100%' });
export const Panel = style([
  ScrollableMenuRows,
  { display: 'grid', gap: config.space.S200, padding: config.space.S200 },
]);
export const Presets = style({ display: 'flex', flexWrap: 'wrap', gap: config.space.S100 });
