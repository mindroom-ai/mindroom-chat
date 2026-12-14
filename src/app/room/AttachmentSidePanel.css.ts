import { createContainer, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import {
  ControlCore,
  ControlExtras,
  ControlPill,
  ControlSeparator,
} from '../ui/panels/PanelFrame.css';
import * as SidePanel from '../ui/panels/SidePanel.css';

const panel = createContainer();
const compact = `${panel} (max-width: 18rem)`;
const closeTabSize = 'max(24px, 1.25rem)';
const tabGroupEndPadding = 4;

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
  minInlineSize: 0,
  overflowX: 'auto',
  scrollbarWidth: 'thin',
  paddingBlock: toRem(2),
});
export const SingleTabGroup = style({ display: 'flex', flex: 1, minInlineSize: 0 });
export const TabGroup = style({
  display: 'flex',
  alignItems: 'center',
  flexShrink: 0,
  // Leave at least 48px for the filename after padding and the close button at 150% zoom.
  minInlineSize: 100,
  maxInlineSize: 'max(100px, 100%)',
  paddingInlineEnd: tabGroupEndPadding,
  borderRadius: config.radii.R300,
  selectors: {
    '&:hover': { backgroundColor: color.Surface.ContainerHover },
    '&:has([aria-selected="true"])': {
      backgroundColor: color.SurfaceVariant.Container,
      boxShadow: `inset 0 0 0 1px ${color.SurfaceVariant.ContainerLine}`,
    },
    '&:has([aria-selected="true"]):hover': { backgroundColor: color.SurfaceVariant.ContainerHover },
  },
});
const TabButton = style({
  border: 0,
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  borderRadius: config.radii.R300,
  selectors: {
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
  },
});
export const Tab = style([
  TabButton,
  {
    flex: '1 1 auto',
    minInlineSize: 0,
    minBlockSize: toRem(30),
    padding: '0 8px',
    font: 'inherit',
    fontSize: toRem(14),
    fontWeight: 500,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
]);
// Leave room for the focused tab's close button on the tablist's inline end.
globalStyle(`${Tabs}:has(> ${TabGroup} > ${Tab}:focus)`, {
  scrollPaddingInlineEnd: `calc(${closeTabSize} + ${tabGroupEndPadding}px)`,
});
export const CloseTab = style([
  TabButton,
  {
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    inlineSize: closeTabSize,
    blockSize: closeTabSize,
    padding: 0,
    color: color.SurfaceVariant.OnContainer,
    selectors: { '&:hover': { backgroundColor: color.SurfaceVariant.ContainerActive } },
  },
]);
export const Document = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minHeight: 0,
});
globalStyle(`[data-dragging] ${Panel} iframe`, { pointerEvents: 'none' });
