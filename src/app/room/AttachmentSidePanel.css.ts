import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import * as SidePanel from '../ui/panels/SidePanel.css';

export const Panel = style([SidePanel.Panel, {}]);
export const Header = style([
  SidePanel.Header,
  { flexWrap: 'nowrap', paddingInline: config.space.S200 },
]);
export const Tabs = style({
  display: 'flex',
  gap: config.space.S100,
  flex: '1 1 auto',
  minWidth: 0,
  overflowX: 'auto',
  scrollbarWidth: 'thin',
  padding: config.space.S100,
});
export const TabGroup = style({
  display: 'flex',
  flexShrink: 0,
  maxWidth: '100%',
  borderRadius: config.radii.R300,
  selectors: { '&:has([aria-selected="true"])': { background: color.SurfaceVariant.Container } },
});
const TabButton = style({
  border: 0,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  borderRadius: config.radii.R300,
  selectors: { '&:focus-visible': { outline: '2px solid currentColor', outlineOffset: -2 } },
});
export const Tab = style([
  TabButton,
  {
    padding: config.space.S200,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
]);
export const CloseTab = style([TabButton, { paddingInline: config.space.S100, flexShrink: 0 }]);
export const Document = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minHeight: 0,
});
globalStyle(`[data-dragging] ${Panel} iframe`, { pointerEvents: 'none' });
