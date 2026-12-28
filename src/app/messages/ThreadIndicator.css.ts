import { keyframes, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** Items in a row, centered on the text line. */
const inlineRow = { display: 'inline-flex', alignItems: 'center' } as const;

/**
 * The "N replies" chip under a message that starts a thread, and the composer's thread label.
 * Interactive chips reserve 44 px on touch screens, clear of reactions and the following row.
 */
export const ThreadIndicator = style([
  {
    ...inlineRow,
    alignSelf: 'flex-start',
    gap: config.space.S100,
    minWidth: 0,
    maxWidth: '100%',
    padding: `${toRem(2)} ${config.space.S200}`,
    borderRadius: config.radii.R300,
    border: `solid ${config.borderWidth.B300} ${color.SurfaceVariant.ContainerLine}`,
    background: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    font: 'inherit',
    textAlign: 'start',
    selectors: {
      'button&': { cursor: 'pointer' },
      'button&:hover, button&:focus-visible': {
        background: color.SurfaceVariant.ContainerHover,
      },
      'button&:focus-visible': {
        outline: `${config.borderWidth.B400} solid ${color.Primary.Main}`,
        outlineOffset: toRem(1),
      },
      'button&:active': {
        background: color.SurfaceVariant.ContainerActive,
      },
    },
    '@media': {
      '(pointer: coarse)': {
        selectors: {
          'button&': { minBlockSize: 44, minInlineSize: 44, boxSizing: 'border-box' },
        },
      },
    },
  },
]);

export const ThreadIndicatorTitled = style({
  display: 'inline-grid',
  gridTemplateColumns: 'auto minmax(0, 1fr)',
  alignItems: 'start',
  alignContent: 'center',
  maxWidth: 'min(100%, 35rem)',
});

export const ThreadIndicatorBody = style({
  fontSize: config.fontSize.L400,
  lineHeight: toRem(18),
  overflowWrap: 'anywhere',
});

export const ThreadIndicatorTitle = style({ fontWeight: 600 });

export const ThreadIndicatorMetadata = style({
  ...inlineRow,
  gap: config.space.S100,
  // The count's text sits on the title's baseline; `middle` set it 1-2 px lower.
  verticalAlign: 'baseline',
  whiteSpace: 'nowrap',
});

/** A resolved thread's chip takes the success tint and steps back a little. */
export const ThreadIndicatorResolved = style({
  borderColor: color.Success.ContainerLine,
  background: color.Success.Container,
  color: color.Success.OnContainer,
  selectors: {
    'button&:hover, button&:focus-visible': {
      background: color.Success.ContainerHover,
    },
  },
  opacity: 0.9,
});

/** The accent over the timeline's surface, `share` of it, for the unread chip's tints. */
const accentTint = (share: number) =>
  `color-mix(in srgb, ${color.Primary.Main} ${share}%, ${color.Surface.Container})`;
const unreadBackground = accentTint(16);

/**
 * An unread thread's chip takes the accent: a pale tint, an accent rim (80%, 3:1 or more on every
 * palette) and the accent's container text (4.5:1 or more). Declared after the resolved chip, so
 * while the thread is unread its tint wins over the success tint.
 */
export const ThreadIndicatorUnread = style({
  borderColor: accentTint(80),
  background: unreadBackground,
  color: color.Primary.OnContainer,
  opacity: 1,
  selectors: {
    'button&:hover, button&:focus-visible': { background: accentTint(24) },
    'button&:active': { background: accentTint(30) },
  },
});

/** The solid accent @ of an unread thread whose new replies name the user. */
export const ThreadMentionPill = style({
  flexShrink: 0,
  minWidth: toRem(18),
  height: toRem(18),
  padding: `0 ${toRem(4)}`,
  justifyContent: 'center',
});

export const ThreadIndicatorLabel = style({
  minWidth: 0,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  selectors: {
    [`${ThreadIndicatorTitled} &`]: { fontWeight: 500 },
  },
});

export const ThreadParticipants = style({
  ...inlineRow,
  paddingInlineStart: toRem(2),
});

// Each face overlaps the one before it by this much.
const participantOverlap = `-${toRem(6)}`;

/** One stacked avatar; each overlaps the previous one. */
export const ThreadParticipant = style({
  width: toRem(18),
  height: toRem(18),
  flexShrink: 0,
  borderRadius: '50%',
  boxShadow: `0 0 0 ${toRem(2)} ${color.SurfaceVariant.Container}`,
  selectors: {
    '& + &': {
      marginInlineStart: participantOverlap,
    },
    // The ring that parts the faces takes the unread chip's tint.
    [`${ThreadIndicatorUnread} &`]: {
      boxShadow: `0 0 0 ${toRem(2)} ${unreadBackground}`,
    },
    // On a Compact thread bar the faces are a full 24 px tile whose outer pixel is a hairline
    // ring in the surface color, so the overlap reads as a cut-out rather than a shadow.
    '[data-compact-card-metadata] &': {
      boxSizing: 'border-box',
      width: toRem(24),
      height: toRem(24),
      border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.Container}`,
      boxShadow: 'none',
    },
  },
});

/** "Scheduled" label of a thread with pending scheduled tasks, beside its stats. */
export const ThreadScheduledIndicator = style({
  minWidth: 0,
  maxWidth: toRem(180),
  overflow: 'hidden',
  color: color.Secondary.Main,
});

export const ThreadScheduledIcon = style({
  flexShrink: 0,
  display: 'block',
  color: 'currentColor',
});

// Holding each pose limits redraws to 20 per second.
const pulseSteps = 40;
const pulseFrames = Array.from({ length: pulseSteps + 1 }, (_, step) => {
  const fade = (1 - Math.cos((2 * Math.PI * step) / pulseSteps)) / 2;
  const opacity = (1 - 0.65 * fade).toFixed(4);
  const scale = (1 - 0.2 * fade).toFixed(4);
  return [`${(step * 100) / pulseSteps}%`, { opacity, transform: `scale(${scale})` }];
});
const streamingPulse = keyframes(Object.fromEntries(pulseFrames));

/** Pulsing dot of a thread an agent is replying in. */
export const ThreadStreamingDot = style({
  display: 'inline-block',
  flexShrink: 0,
  width: toRem(6),
  height: toRem(6),
  borderRadius: '50%',
  backgroundColor: color.Success.Main,
  animation: `${streamingPulse} 2s step-end infinite`,
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      animation: 'none',
    },
  },
});
