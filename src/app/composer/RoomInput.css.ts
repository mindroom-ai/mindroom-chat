import { fallbackVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import {
  compactControlGap,
  compactControlPadding,
  inlineControlSize,
  Editor,
  EditorFrame,
  EditorSlotAfter,
  tinyFrame,
} from '../editor/Editor.css';
import {
  modelTriggerReach,
  Trigger as ModelPickerTrigger,
  TriggerDivider,
} from '../models/ModelPicker.css';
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
        inlineSize: inlineControlSize,
        blockSize: inlineControlSize,
        borderRadius: '8px',
        paddingInline: fallbackVar(compactControlPadding, config.space.S100),
      },
    },
  },
]);

globalStyle(`${EditorFrame} ${ComposerIconButton} > svg`, { maxWidth: '100%' });

// Keep the glass material, but give Send the solid primary fill and contrast of a primary action.
const primarySendActive = '&&&:is(:active, [aria-expanded="true"]):not(:disabled)';
export const ComposerPrimarySend = style({
  selectors: {
    '&&&': { background: color.Primary.Main, color: color.Primary.OnMain },
    '&&&:focus-visible:not(:disabled)': { background: color.Primary.MainHover },
    [primarySendActive]: { background: color.Primary.MainActive },
  },
  '@media': {
    '(hover: hover)': {
      selectors: {
        '&&&:hover:not(:disabled)': { background: color.Primary.MainHover },
        // The hover rules follow the base rules in the emitted CSS.
        [primarySendActive]: { background: color.Primary.MainActive },
      },
    },
  },
});

// Controls outside the editor card, such as recording, opt in explicitly.
export const ConversationTools = style({});
export const ConversationTool = style({});
const cardTool = `${ConversationTools}${ConversationTools} ${Editor} button:is(${ComposerIconButton}, ${ModelPickerTrigger})`;
const optedInTool = `${ConversationTools}${ConversationTools} button${ConversationTool}`;
// Outrank the opaque glass variant too, without changing the ::after touch target.
const conversationTool = `:is(${cardTool}, ${optedInTool}):not(${ComposerPrimarySend})`;
globalStyle(conversationTool, {
  background: 'transparent',
  boxShadow: 'none',
  outline: 'none',
  backdropFilter: 'none',
  WebkitBackdropFilter: 'none',
});
globalStyle(`${conversationTool}::before`, { display: 'none' });

const contrast = '(prefers-contrast: more)';
const forced = '(forced-colors: active)';
const hover = '(hover: hover)';
const stateLine = { boxShadow: `inset 0 0 0 1px ${color.SurfaceVariant.OnContainer}` };
const systemHighlight = {
  forcedColorAdjust: 'none',
  backgroundColor: 'Highlight',
  color: 'HighlightText',
} as const;
globalStyle(`${conversationTool}:hover:not(:disabled)`, {
  '@media': {
    [hover]: { backgroundColor: color.SurfaceVariant.ContainerHover },
    [`${hover} and ${contrast}`]: stateLine,
    [`${hover} and ${forced}`]: systemHighlight,
  },
});
const open = `[aria-haspopup][aria-expanded="true"]`;
// This (0,8,1) outranks glassExpanded (0,7,1); Hide formatting is not a popover.
globalStyle(`${conversationTool}:is(:active, [aria-pressed="true"], ${open}):not(:disabled)`, {
  backgroundColor: color.SurfaceVariant.ContainerActive,
  '@media': { [contrast]: stateLine, [forced]: systemHighlight },
});
globalStyle(`${conversationTool}:focus-visible`, {
  outline: `2px solid ${color.Primary.Main}`,
  '@media': { [forced]: { outlineColor: 'Highlight' } },
});

const modelTrigger = `${EditorFrame} button${ModelPickerTrigger}`;
globalStyle(modelTrigger, {
  // Its contents still set the width; the block size keeps the controls on the same centerline.
  blockSize: inlineControlSize,
  '@container': {
    [tinyFrame]: {
      maxInlineSize: '100%',
      gap: compactControlGap,
      paddingInline: compactControlPadding,
      vars: { [modelTriggerReach]: `calc(${compactControlGap} / 2)` },
    },
  },
});
globalStyle(`${modelTrigger} > :is(svg, img)`, {
  '@container': { [tinyFrame]: { minInlineSize: 0 } },
});
globalStyle(`${EditorFrame} ${TriggerDivider}`, {
  '@container': { [tinyFrame]: { display: 'none' } },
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

const loneReach = '6px';
/** Send on a phone, alone beside the text box: 44 px wide to a finger too. */
export const ComposerLoneButton = style([touchTarget(loneReach), noSelect]);

// With 8px block padding, the 44px square reaches within 2px of the card's block edge.
// Leave 9px beyond its inline end to clear the 16px radius without raising the control row.
const loneInset = `calc(${loneReach} + ${toRem(9)})`;
globalStyle(`${ConversationTools} ${EditorSlotAfter}:has(${ComposerLoneButton})`, {
  '@media': {
    '(pointer: coarse)': { paddingInlineEnd: `max(${config.space.S200}, ${loneInset})` },
  },
});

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
