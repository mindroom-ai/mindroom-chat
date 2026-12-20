import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import {
  glassDenseOverBackdrop,
  glassFloating,
  glassOutline,
  glassSurface,
} from '../../ui/styles/Glass.css';
import { composerStackGap } from '../../ui/styles/RoomOverlay.css';
import { globalTouchTarget } from '../../ui/styles/touchTarget';
import { ConversationTool, ConversationTools } from '../RoomInput.css';

// The bar floats above the composer, as tall as the composer's single text line.
const CAPSULE_MIN_HEIGHT = toRem(40);

// Composer-aligned container shared by voice recording and dictation bars.
export const Container = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
  marginBlockEnd: composerStackGap,
});

// Floating recording bar above the composer card; keeps a line around it when glass is off.
export const Capsule = style([
  glassSurface({ level: 'control', variant: 'SurfaceVariant' }),
  glassFloating,
  glassDenseOverBackdrop,
  glassOutline,
  {
    display: 'flex',
    flex: '1 1 auto',
    alignItems: 'center',
    gap: config.space.S200,
    minWidth: 0,
    minBlockSize: CAPSULE_MIN_HEIGHT,
    borderRadius: corner.composer,
    paddingBlock: config.space.S100,
    paddingInline: config.space.S200,
  },
  { color: color.SurfaceVariant.OnContainer },
]);

export const CapsuleStacked = style([
  Capsule,
  {
    flexDirection: 'column',
    alignItems: 'stretch',
    justifyContent: 'center',
    gap: config.space.S100,
  },
]);

export const ControlsRow = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  inlineSize: '100%',
  minInlineSize: 0,
});

// The waveform takes the squeeze, not the side buttons: WebKit shrinks a button below its icon,
// which turned them into tall slivers with shrunken icons beside a long label.
export const Control = style({
  flexShrink: 0,
});

const capsuleControl = `${ConversationTools} ${Control}${ConversationTool}`;
globalStyle(capsuleControl, { inlineSize: '32px', blockSize: '32px', borderRadius: '8px' });
// Target only the glyph, not the spinner nested in its own span.
globalStyle(`${capsuleControl} > svg`, {
  inlineSize: config.size.X200,
  blockSize: config.size.X200,
  maxBlockSize: '100%',
});
globalTouchTarget(capsuleControl, `calc(${config.space.S200} / 2)`);

// Keep the full touch height inside the row, clear of the capsule rim and dictation text.
globalStyle(`${ConversationTools} ${ControlsRow}`, {
  '@media': { '(pointer: coarse)': { minBlockSize: '44px' } },
});

// A busy control stays disabled without fading its spinner.
export const ControlBusy = style({
  selectors: {
    '&&[disabled], &&[aria-disabled="true"]': { opacity: '1 !important', cursor: 'progress' },
  },
});

// Digits of equal width keep the elapsed time from jittering as it counts up.
export const Timer = style({
  fontVariantNumeric: 'tabular-nums',
  textAlign: 'end',
  minInlineSize: '3.5ch',
  flex: 'none',
});

// Announces recording state changes to screen readers without showing them.
export const HiddenStatus = style({
  position: 'absolute',
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  whiteSpace: 'nowrap',
  border: 0,
});

// The row already reserves its full touch height; keep padding at visible text edges only.
const activeCapsule = `${ConversationTools} ${CapsuleStacked}`;
globalStyle(`${activeCapsule}:has(> ${ControlsRow}:first-child)`, {
  '@media': { '(pointer: coarse)': { paddingBlockStart: 0 } },
});
globalStyle(`${activeCapsule}:has(> ${ControlsRow} + ${HiddenStatus})`, {
  '@media': { '(pointer: coarse)': { paddingBlockEnd: 0 } },
});
