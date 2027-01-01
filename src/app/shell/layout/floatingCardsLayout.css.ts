import { createVar, fallbackVar, globalStyle } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { DropArea, DropZone } from '../../room/SecondThreadDropZone.css';
import { Open as RecoveryOpen, Recovery } from '../../room/SecondThreadRecovery.css';
import {
  FloatingShell,
  PageDivider,
  PageSurface,
  cardRadius,
} from '../../ui/page/floatingCards.css';
import { PageNavContent, PageNavHeader, PageNavTrack } from '../../ui/page/style.css';
import { Handle, Panel, panelPillAccent } from '../../ui/panels/ResizablePanel.css';
import { corner } from '../../ui/styles/corners';
import { MinimapContainer } from '../../timeline/TimelineMinimap.css';
import { RecentlyOpenedPanel } from '../../sidebar/threads/threadNav.css';

// Floating cards: wherever the navigation and the content share the screen, the rail and the room
// list sit on the app background and every page, and every side panel beside a room, is a card
// inset by S200 from the window's edges, from the list and from each other. Dialogs render in a
// portal outside the shell, so their pages stay as they are; phones, also held sideways, keep the
// full-bleed layout. The markers these rules start from are in ui/page/floatingCards.css.ts.

globalStyle(FloatingShell, { backgroundColor: 'var(--app-frame-bg-color)' });

const CARD_GAP = config.space.S200;
const cardTopGap = createVar();
const CARD_BLOCK_GAPS = `${fallbackVar(cardTopGap, CARD_GAP)} ${CARD_GAP}`;

// The signed-in macOS controls sit beside ClientFrame, which carries FloatingShell.
globalStyle(`[data-titlebar-controls] ~ ${FloatingShell}`, {
  vars: { [cardTopGap]: toRem(2) },
});

const card = {
  // The line is a shadow just outside the card, so it takes no width from what the card holds.
  boxShadow: `0 0 0 ${config.borderWidth.B300} ${color.Background.ContainerLine}`,
  borderRadius: cardRadius,
  backgroundColor: color.Surface.Container,
  // Clips content to the rounded corners without making the card a scroll container, so sticky
  // headers inside keep sticking to their own scrolling areas.
  overflow: 'clip',
} as const;

globalStyle(`${FloatingShell} ${PageSurface}:not(${PageSurface} *)`, {
  ...card,
  marginBlock: CARD_BLOCK_GAPS,
  marginInline: CARD_GAP,
});

globalStyle(`${FloatingShell} ${PageDivider}`, { display: 'none' });

// A side panel of a room is a card of the conversation's height, a gap after the conversation. The
// room keeps the gap at its end around the panel, so the panel's card is as wide as the panel. A
// panel inside a page (the room page's thread column) is part of the page's card and stays flat,
// its splitter's line between it and the conversation. The room and the lobby lay out in a panel
// row (`PanelRow`); the rule asks only that row, as any element a `:has()` may match is checked
// again on every change below it, which in a long room is the whole page. The row, not the panel,
// is the one outside a page: an ancestor test inside the `:has()` makes WebKit check every element
// added anywhere in the document against it (~0.2 ms a message row).
const SIDE_PANEL = `${Panel}[data-side='end']:not(${PageSurface} *)`;
const RECOVERY = `${FloatingShell} ${Recovery}:not(${PageSurface} *)`;
const END_PANE = `:is(${Panel}[data-side='end'], ${Recovery})`;
const PANEL_ROW = `${FloatingShell} [data-panel-row]:not(${PageSurface}, ${PageSurface} *)`;
globalStyle(PANEL_ROW, {
  vars: { '--mr-panel-row-end-gap': CARD_GAP },
});
globalStyle(`${PANEL_ROW}:has(> ${END_PANE}, > [data-side-panel-host] > ${END_PANE})`, {
  paddingInlineEnd: 'var(--mr-panel-row-end-gap)',
});
globalStyle(`${FloatingShell} ${SIDE_PANEL}`, { paddingBlock: CARD_BLOCK_GAPS });
// Expanded, a panel takes the conversation's place, so it keeps the gap on both sides.
globalStyle(`${FloatingShell} ${SIDE_PANEL}[data-filled]`, {
  paddingInlineStart: CARD_GAP,
});
globalStyle(`${FloatingShell} ${SIDE_PANEL} > :first-child, ${RECOVERY}`, card);
globalStyle(RECOVERY, { marginBlock: CARD_BLOCK_GAPS });

// Round the inset focus outline without changing the recovery tab at rest.
globalStyle(`${RECOVERY} > ${RecoveryOpen}:focus-visible`, { borderRadius: corner.row });

// Inset only the paint to match the side panel; the drag target still spans the row's height.
globalStyle(`${PANEL_ROW} > ${DropZone}`, { paddingBlock: CARD_BLOCK_GAPS, paddingInline: 0 });
globalStyle(`${PANEL_ROW} > ${DropZone} > ${DropArea}`, { borderRadius: cardRadius });

// The splitters run through the gaps: each handle moves half a gap off its panel's edge, so it and
// its line sit in the middle of the gap, and the line shows only while the splitter is used. A
// splitter inside a page has no gap: it stays on the edge, its line always shown.
const HALF_GAP = `calc(${CARD_GAP} / 2)`;
// With a mouse the handle is exactly the gap, so it takes nothing from the list's scrollbar or the
// cards; touch keeps its wider target.
globalStyle(`${FloatingShell} ${Panel}`, {
  '@media': { '(pointer: fine)': { vars: { '--mr-panel-handle-inset': HALF_GAP } } },
});
const handleOffset = `calc(-1 * var(--mr-panel-handle-inset) - ${HALF_GAP})`;
globalStyle(`${FloatingShell} ${Panel}[data-side='start'] > ${Handle}`, {
  insetInlineEnd: handleOffset,
});
globalStyle(`${FloatingShell} ${SIDE_PANEL} > ${Handle}${Handle}`, {
  insetInlineStart: handleOffset,
});
// In floating cards, the handle indicator is a centered vertical pill inside the card bounds:
// hidden at rest, revealed on hover/focus/active/drag, leaving charging and armed rules intact.
globalStyle(
  `${FloatingShell} ${Panel}:not(${PageSurface} *) > ${Handle} [data-panel-handle-pill]`,
  {
    vars: {
      '--mr-pill-base-width': '3.5px',
      '--mr-pill-base-height': 'min(82px, calc(100% - 40px))',
      '--mr-pill-target-height': 'calc(100% - 28px)',
      '--mr-pill-radius': config.radii.Pill,
      // This pill is painted on the frame's gutter, not on the reading surface.
      [panelPillAccent]: `var(--app-frame-accent-color, ${color.Primary.Main})`,
    },
  }
);
globalStyle(
  `${FloatingShell} ${Panel}:not(${PageSurface} *, [data-expand-charging], [data-expand-preview], [data-collapse-charging]) > ${Handle} [data-panel-handle-pill]`,
  {
    inlineSize: 'var(--mr-pill-base-width)',
    blockSize: 'var(--mr-pill-base-height)',
    borderRadius: config.radii.Pill,
    opacity: 0,
  }
);
globalStyle(
  `${FloatingShell} ${Panel}:not(${PageSurface} *, [data-expand-charging], [data-expand-preview], [data-collapse-charging]) > ${Handle}:is(:hover, :focus-visible, :active) [data-panel-handle-pill], ${FloatingShell} ${Panel}[data-dragging]:not(${PageSurface} *, [data-expand-charging], [data-expand-preview], [data-collapse-charging]) > ${Handle} [data-panel-handle-pill]`,
  { opacity: 1 }
);
globalStyle(
  `${FloatingShell} ${SIDE_PANEL} > :is([data-panel-expand-ghost], [data-panel-collapse-overlay])`,
  { insetBlock: CARD_BLOCK_GAPS, borderRadius: cardRadius }
);
globalStyle(
  `${FloatingShell} ${Panel}[data-side='start']:not(${PageSurface} *) > [data-panel-collapse-overlay]`,
  {
    insetBlock: CARD_BLOCK_GAPS,
    insetInlineStart: CARD_GAP,
    insetInlineEnd: config.space.S300,
    borderRadius: cardRadius,
  }
);
globalStyle(`${PANEL_ROW} > [data-conversation-behind-panel]`, {
  transition: 'opacity 140ms ease',
  '@media': {
    '(prefers-reduced-motion: reduce)': { transition: 'none' },
  },
});
globalStyle(
  `${PANEL_ROW}:has(> ${Panel}[data-side='end'][data-expand-charging], > [data-side-panel-host] > ${Panel}[data-side='end'][data-expand-charging]) > [data-conversation-behind-panel]`,
  { opacity: 0.55 }
);

// The conversation's minimap keeps off the card's edge, where it would read as a splitter grip.
globalStyle(`${FloatingShell} ${MinimapContainer}`, { insetInlineStart: toRem(2) });

// The card's gap now separates the list from the page, so rows end S300 before the column's edge:
// the open row's highlight sits as far from the card as from the rail. The list's scrollbar moves
// into the column's last S300, clear of the rows; the splitter stays grabbable across the gap. The
// column's title ends where the rows do, so its menu button lines up with them.
globalStyle(`${FloatingShell} ${PageNavContent}`, { paddingInlineEnd: config.space.S300 });
globalStyle(`${FloatingShell} ${PageNavTrack}${PageNavTrack}${PageNavTrack}`, {
  insetInlineEnd: 0,
});
globalStyle(`${FloatingShell} ${PageNavHeader}`, { paddingInlineEnd: config.space.S300 });
// The Recently Opened panel at the column's foot ends on the same line.
globalStyle(`${FloatingShell} ${RecentlyOpenedPanel}`, { paddingInlineEnd: config.space.S300 });
