import { createVar, globalStyle, style, type GlobalStyleRule } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { ScrollableMenuRows } from '../ui/ScrollableMenu.css';
import { SearchPlaceholder, ShortcutHint } from '../ui/SearchField.css';

// Keep the inset override and click targets in the lazy stylesheet with the signed-in controls.
globalStyle(
  "html[data-shell='desktop'][data-custom-titlebar][data-fullscreen]:has(#root [data-titlebar-controls])",
  { vars: { '--app-inset-top': '36px' } }
);
// Never carve the layout boxes (or the gaps between buttons) out of the native drag region.
globalStyle('#root [data-titlebar-controls] button', {
  pointerEvents: 'auto',
  WebkitAppRegion: 'no-drag',
} as unknown as GlobalStyleRule);

const sidebarStart = createVar();
const launcherStart = createVar();
const targetSize = 28;
const historyGap = 2;
const clusterGap = 8;
// The sidebar toggle, three history buttons, and the gaps within and around the cluster.
const launcherOffset = 4 * targetSize + 2 * historyGap + 2 * clusterGap;
export const Controls = style({
  position: 'fixed',
  insetBlockStart: 0,
  insetInline: 0,
  blockSize: 'var(--app-inset-top, 36px)',
  display: 'flex',
  alignItems: 'center',
  pointerEvents: 'none',
  zIndex: 1,
  vars: {
    [sidebarStart]: 'var(--app-titlebar-controls-left, 78px)',
    [launcherStart]: `calc(${sidebarStart} + ${launcherOffset}px)`,
  },
  selectors: {
    'html[data-fullscreen] &': { vars: { [sidebarStart]: '12px' } },
  },
});

globalStyle(`${Controls} [data-titlebar-sidebar]`, {
  position: 'absolute',
  // eslint-disable-next-line no-restricted-syntax -- native traffic lights are at the physical left
  left: sidebarStart,
});

const launcherWidth = 480;
export const Center = style({
  position: 'absolute',
  // eslint-disable-next-line no-restricted-syntax -- keep the history cluster clear of the physical left controls in both directions
  left: `max(${launcherStart}, calc(50% - ${launcherWidth / 2}px))`,
  inlineSize: `min(${launcherWidth}px, max(170px, 100% - 2 * ${launcherStart}), 100% - ${launcherStart} - 8px)`,
});

export const Steps = style({
  position: 'absolute',
  // eslint-disable-next-line no-restricted-syntax -- the arrow cluster always sits physically left of the launcher
  right: `calc(100% + ${clusterGap}px)`,
  display: 'flex',
  gap: historyGap,
});

export const Button = style({
  display: 'grid',
  placeItems: 'center',
  width: targetSize,
  height: targetSize,
  padding: 0,
  border: 0,
  borderRadius: 7,
  color: color.Background.OnContainer,
  cursor: 'pointer',
  selectors: {
    '&:enabled:hover, &:enabled[aria-haspopup][aria-expanded="true"]': {
      backgroundColor: color.Background.ContainerHover,
    },
    '&:enabled:active': { backgroundColor: color.Background.ContainerActive },
    '&:focus-visible': { outline: `2px solid ${color.Primary.Main}`, outlineOffset: -2 },
    '&:disabled': { opacity: 0.32, cursor: 'default' },
  },
});

export const Launcher = style({
  // The Mac chrome is a fixed 36px strip, independent of rem-based Page Zoom below it.
  selectors: {
    '&&': { inlineSize: '100%', blockSize: targetSize, borderRadius: 7, gap: 6, paddingInline: 7 },
    '&:hover, &[aria-expanded="true"]': { backgroundColor: color.Background.ContainerActive },
  },
});
globalStyle(`${Launcher} > svg`, { inlineSize: 17, blockSize: 17, flexShrink: 0 });
globalStyle(`${Launcher} .${SearchPlaceholder}`, { fontSize: 13, lineHeight: '17px' });
globalStyle(`${Launcher} .${ShortcutHint}`, {
  display: 'inline-flex',
  paddingInline: 4,
  paddingBlock: 0,
  blockSize: 18,
  flexShrink: 0,
});
globalStyle(`${Launcher} kbd span`, { fontSize: 11, lineHeight: '14px' });

export const RecentMenu = style({
  selectors: { '&&': { inlineSize: 'min(22rem, 100vi - 1.25rem)' } },
});
export const RecentHeading = style({ padding: `${config.space.S200} ${config.space.S300}` });
export const RecentScroll = style([ScrollableMenuRows, { maxBlockSize: toRem(340) }]);
export const RecentRow = style({
  selectors: {
    '&&': {
      inlineSize: '100%',
      blockSize: 'auto',
      minBlockSize: toRem(42),
      gap: config.space.S200,
    },
  },
});
export const RecentIcon = style({
  display: 'grid',
  placeItems: 'center',
  inlineSize: toRem(26),
  blockSize: toRem(26),
  flexShrink: 0,
  background: color.Secondary.Container,
  color: color.Secondary.OnContainer,
  borderRadius: config.radii.R300,
});
export const RecentCopy = style({ display: 'grid', minInlineSize: 0, flexGrow: 1 });
export const Timestamp = style({
  flexShrink: 0,
  whiteSpace: 'nowrap',
  fontVariantNumeric: 'tabular-nums',
});
