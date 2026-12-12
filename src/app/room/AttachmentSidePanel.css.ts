import { createContainer, globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import {
  ControlCore,
  ControlExtras,
  ControlPill,
  ControlSeparator,
} from '../ui/panels/PanelFrame.css';
import * as SidePanel from '../ui/panels/SidePanel.css';

const panel = createContainer();
const compact = `${panel} (max-width: 18rem)`;

export const Panel = style([
  SidePanel.Panel,
  { containerName: panel, containerType: 'inline-size' },
]);
export const Header = style([
  SidePanel.Header,
  {
    flexWrap: 'nowrap',
    paddingInline: config.space.S200,
    '@container': { [compact]: { columnGap: 4, paddingInline: '8px 4px', paddingBlock: 2 } },
  },
]);

// Fit the four actions in the height of one header rather than using up the tab strip's width.
globalStyle(`${Header} ${ControlPill}`, {
  '@container': { [compact]: { display: 'grid', gridTemplateColumns: 'repeat(2, 28px)', gap: 2 } },
});
globalStyle(`${Header} :is(${ControlExtras}, ${ControlCore})`, {
  '@container': { [compact]: { display: 'contents' } },
});
globalStyle(`${Header} ${ControlSeparator}`, { '@container': { [compact]: { display: 'none' } } });
globalStyle(`${Header} ${ControlPill} button`, {
  '@container': {
    [compact]: { inlineSize: 28, minInlineSize: 28, blockSize: 24, minBlockSize: 24, padding: 0 },
  },
});
globalStyle(`${Header} ${ControlPill} button svg`, {
  '@container': { [compact]: { inlineSize: 16, blockSize: 16 } },
});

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
  minInlineSize: 96,
  maxInlineSize: 'max(96px, 100%)',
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
