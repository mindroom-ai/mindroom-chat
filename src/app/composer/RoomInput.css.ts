import { fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import {
  compactControlGap,
  compactControlPadding,
  compactControlWidth,
  EditorFrame,
} from '../editor/Editor.css';
import { touchTarget } from '../ui/styles/touchTarget';

const noSelect = {
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none',
} as const;

/** On touch, icon buttons grow to 44 px tall and extend at most halfway into the gap. */
export const ComposerIconButton = style([
  touchTarget(`min(2px, calc(${fallbackVar(compactControlGap, '4px')} / 2))`),
  noSelect,
  {
    selectors: {
      [`${EditorFrame} &&`]: {
        maxWidth: compactControlWidth,
        paddingInline: fallbackVar(compactControlPadding, config.space.S100),
      },
    },
  },
]);

globalStyle(`${EditorFrame} ${ComposerIconButton} > svg`, { maxWidth: '100%' });

// Keep the glass material, but give Send the solid primary fill and contrast of a primary action.
export const ComposerDesktopSend = style({
  selectors: {
    '&&&': { background: color.Primary.Main, color: color.Primary.OnMain },
    '&&&:is(:hover, :focus-visible):not(:disabled)': { background: color.Primary.MainHover },
    '&&&:active:not(:disabled)': { background: color.Primary.MainActive },
  },
});

// Idle tools recede into the desktop conversation composer; only Send keeps a solid fill.
const desktopTool = `${EditorFrame} ${ComposerIconButton}:not(${ComposerDesktopSend})`;
const idleDesktopTool = `${desktopTool}:not(:is(:hover, :focus-visible, :active, [aria-pressed="true"], [aria-expanded="true"]))`;
const translucent =
  '(prefers-reduced-transparency: no-preference) and (prefers-contrast: no-preference) and (forced-colors: none)';
globalStyle(idleDesktopTool, {
  '@media': {
    [translucent]: {
      backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 16%, transparent)`,
      boxShadow: 'none',
    },
  },
});
globalStyle(`${idleDesktopTool}::before`, { '@media': { [translucent]: { opacity: 0.22 } } });
globalStyle(`${desktopTool}[aria-expanded="true"]`, {
  backgroundColor: color.SurfaceVariant.ContainerActive,
});

/** A picker in the composer's row (Home's agent and room): its choice, then a chevron. */
export const ComposerPickerButton = style([
  touchTarget('2px'),
  {
    width: 'auto',
    minWidth: 0,
    maxWidth: '11.25rem',
    gap: '0.25rem',
    paddingInline: '0.375rem',
    flexShrink: 1,
    fontSize: '0.875rem',
  },
]);

/** Send on a phone, alone beside the text box: 44 px wide to a finger too. */
export const ComposerLoneButton = style([touchTarget('6px'), noSelect]);

export const ComposerSendMenu = style(noSelect);

/** The rows of the phone composer's "More actions" menu, 44 px tall so each takes a finger. */
export const ComposerMenuItem = style({ minHeight: '44px' });

/** Highlights the composer frame in Warning amber while composing an unsent fork draft. */
export const ComposerForkDraft = style({
  selectors: {
    '&&&::before': { display: 'none' },
    '&&&': {
      boxShadow: `inset 0 0 0 1.5px color-mix(in srgb, ${color.Warning.Main} 65%, transparent), 0 2px 8px rgb(0 0 0 / 5%)`,
    },
    '&&&:focus-within': {
      boxShadow: `inset 0 0 0 2px ${color.Warning.Main}, 0 2px 8px rgb(0 0 0 / 5%)`,
    },
  },
});
