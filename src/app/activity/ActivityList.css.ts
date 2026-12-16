import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { ACTION_TOUCH_ROW_GAP } from '../approvals/approvalTouchSpacing';
import { approvalArgumentsArea, Expanded } from '../approvals/ApprovalArgumentFields.css';
import { InlineScrollFade, inlineScrollFadeLength } from '../ui/inlineScrollFade.css';
import { corner } from '../ui/styles/corners';
import { globalTouchTarget, touchTarget } from '../ui/styles/touchTarget';

const { space, borderWidth } = config;
/** A flex column, and a flex row centred across, the two layouts the list is built of. */
const stack = { display: 'flex', flexFlow: 'column nowrap' } as const;
const strip = { display: 'flex', flexFlow: 'row nowrap', alignItems: 'center' } as const;
const roundDot = (size: number) => ({
  inlineSize: toRem(size),
  blockSize: toRem(size),
  borderRadius: '50%',
});
const hairline = `${borderWidth.B300} solid ${color.Background.ContainerLine}`;

export const List = style({ ...stack, minInlineSize: 0 });

export const Header = style({
  ...strip,
  columnGap: space.S200,
  padding: `${space.S200} ${space.S300}`,
});
// Header icon buttons sit 8 px (`S200`) from the switch and from each other: 4 px (`S100`) inline
// keeps neighbours disjoint while reaching 44 px tall.
globalTouchTarget(`${Header} > button`, space.S100);

/** The Unread label beside its switch; a press on either toggles it. */
export const Toggle = style({ ...strip, columnGap: space.S100, cursor: 'pointer' });
// The switch is 44 px wide already; to a finger it reaches 44 px tall too.
globalTouchTarget(`${Toggle} > [role="switch"]`, '0px');

export const Tabs = style([
  InlineScrollFade,
  {
    ...strip,
    minInlineSize: 0,
    scrollPaddingInline: inlineScrollFadeLength,
    overflowX: 'auto',
    overflowY: 'hidden',
    scrollbarWidth: 'none',
    columnGap: space.S100,
    padding: `${space.S100} ${inlineScrollFadeLength}`,
    borderBlockEnd: hairline,
    // Room inside the sideways scroller's clip so 24 px tabs reach 44 px vertically without scrolling.
    '@media': {
      '(pointer: coarse)': {
        paddingBlock: '10px',
      },
    },
  },
]);
globalStyle(`${Tabs} > [role="tab"]`, {
  flexShrink: 0,
  whiteSpace: 'nowrap',
});
// Tabs sit 4 px (`S100`) apart in a sideways scroller; each reaches halfway across the gap and
// 44 px vertically inside the strip's coarse padding.
globalTouchTarget(`${Tabs} > [role="tab"]`, '2px');

export const AuditLink = style({
  ...strip,
  columnGap: space.S200,
  minBlockSize: toRem(36),
  marginBlock: space.S100,
  marginInline: space.S200,
  paddingInline: space.S200,
  borderRadius: corner.control,
  color: 'inherit',
  textDecoration: 'none',
  overflowWrap: 'anywhere',
  ':hover': { backgroundColor: color.Background.ContainerHover },
  ':focus-visible': { outline: `${borderWidth.B400} solid ${color.Primary.Main}` },
  '@media': { '(pointer: coarse)': { minBlockSize: toRem(44) } },
});

/** The rows, a little apart, so the tinted ones that wait for an answer read as cards. */
// Positioned: a row that left fades at its old place in the list (`useListMotion`).
export const Rows = style({ ...stack, position: 'relative', rowGap: toRem(4) });

export const Divider = style({
  paddingBlock: `${space.S300} ${space.S100}`,
  paddingInline: space.S300,
  color: color.Background.OnContainer,
  letterSpacing: '0.04em',
  textTransform: 'uppercase',
});

export const Row = style({
  position: 'relative',
  display: 'flex',
  columnGap: space.S300,
  padding: `${space.S200} ${space.S300}`,
  borderRadius: corner.row,
  selectors: { '&:hover': { backgroundColor: color.Background.ContainerHover } },
});

/** The row's text, one button that opens its thread. */
export const OpenButton = style({
  ...stack,
  rowGap: toRem(2),
  inlineSize: '100%',
  minInlineSize: 0,
  padding: 0,
  border: 0,
  background: 'transparent',
  color: 'inherit',
  font: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
  borderRadius: corner.control,
  ':focus-visible': {
    outline: `${borderWidth.B400} solid ${color.Primary.Main}`,
    outlineOffset: borderWidth.B400,
  },
});

export const Muted = style({ fontWeight: 400 });

/** Two lines at most of a reply's text, wrapping anywhere so a long word cannot widen the row. */
export const Preview = style({
  overflow: 'hidden',
  display: '-webkit-box',
  overflowWrap: 'anywhere',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
});

export const ErrorText = style({ color: color.Critical.Main });

export const RowNeedsYou = style({
  backgroundColor: color.Warning.Container,
  selectors: { '&:hover': { backgroundColor: color.Warning.ContainerHover } },
});

/** The row of what the page shows beside the list. */
export const RowCurrent = style({ backgroundColor: color.Primary.Container });

/** A read row: its sentence in regular weight, the rest as on an unread one. */
export const RowRead = style({});

export const AvatarSlot = style({ position: 'relative', flexShrink: 0, alignSelf: 'flex-start' });

/** The kind of a row, a small round mark on the avatar's bottom end corner. */
export const KindBadge = style({
  ...roundDot(16),
  position: 'absolute',
  insetInlineEnd: toRem(-4),
  insetBlockEnd: toRem(-3),
  display: 'grid',
  placeItems: 'center',
  border: `${borderWidth.B400} solid ${color.Background.Container}`,
  color: color.Primary.OnMain,
  backgroundColor: color.Secondary.Main,
});

export const KindAttention = style({
  backgroundColor: color.Warning.Main,
  color: color.Warning.OnMain,
});
export const KindMention = style({ backgroundColor: color.Primary.Main });
export const KindDone = style({ backgroundColor: color.Success.Main, color: color.Success.OnMain });
export const KindStopped = style({
  backgroundColor: color.Critical.Main,
  color: color.Critical.OnMain,
});

const bodyRowGap = toRem(2);
export const Body = style({ ...stack, flexGrow: 1, minInlineSize: 0, rowGap: bodyRowGap });

// The arguments toggle reaches above and below its box. Count the space already provided by
// Body and Actions before reserving room between it, the opener and the answer buttons.
globalStyle(`${Body} > [data-approval-arguments]`, {
  '@media': {
    '(pointer: coarse)': {
      paddingBlockStart: `max(0px, ${ACTION_TOUCH_ROW_GAP} / 2 - ${bodyRowGap})`,
      paddingBlockEnd: `max(0px, ${ACTION_TOUCH_ROW_GAP} - ${bodyRowGap} - ${space.S200})`,
    },
  },
});

// The list supplies the width. Leave shared argument fields free to size other surfaces.
globalStyle(`${Body} > [data-approval-arguments] > ${Expanded}`, {
  containerName: approvalArgumentsArea,
  containerType: 'inline-size',
});

export const Line = style({
  display: 'flex',
  alignItems: 'baseline',
  columnGap: space.S100,
  minInlineSize: 0,
});

export const Grow = style({ flexGrow: 1, minInlineSize: 0 });

/** The row's sentence wraps, also inside a user ID, which must show whole after a copied name. */
export const Sentence = style({ flexGrow: 1, minInlineSize: 0, overflowWrap: 'anywhere' });

/** An inviter's user ID, whole: a long one wraps rather than hide the server that tells it apart. */
export const WholeId = style({ minInlineSize: 0, overflowWrap: 'anywhere' });

export const UnreadDot = style({
  ...roundDot(8),
  flexShrink: 0,
  alignSelf: 'center',
  backgroundColor: color.Primary.Main,
});

export const Context = style({
  display: 'flex',
  columnGap: space.S100,
  minInlineSize: 0,
  color: color.Background.OnContainer,
});

export const Actions = style({
  ...strip,
  flexWrap: 'wrap',
  gap: space.S100,
  paddingBlockStart: space.S100,
  // The answer that replaces the buttons repeats the label: it wraps the same way.
  overflowWrap: 'anywhere',
  // To a finger each 32 px action button reaches 6 px up and down (44 px); 12 px (`S300`) between
  // wrapped rows keeps neighbours disjoint. Above the buttons, `S200` clears the opener;
  // the arguments wrapper reserves any extra space its toggle needs.
  '@media': {
    '(pointer: coarse)': {
      rowGap: space.S300,
      paddingBlockStart: space.S200,
    },
  },
});

/**
 * An Activity button (a row's answer, a footer link) grows with a label that wraps in a narrow
 * list (a long option, a long translation) instead of keeping its fixed height and spilling the
 * label's lines over the button above and the one below. A long word, such as a path, wraps too
 * rather than run past the button's sides.
 */
export const ActionButton = style([
  touchTarget('2px'),
  {
    selectors: {
      '&&': {
        height: 'auto',
        minBlockSize: toRem(32),
        paddingBlock: toRem(6),
        textAlign: 'start',
        overflowWrap: 'anywhere',
      },
    },
  },
]);

/**
 * The footer's count of hidden runs: it takes the room its button leaves, so the button keeps
 * its one word whole instead of shrinking with the count, which wraps even a long word in it.
 */
export const FooterText = style({ flex: '1 1 0', minInlineSize: 0, overflowWrap: 'anywhere' });

export const ShowMore = style({
  ...strip,
  justifyContent: 'center',
  padding: `${space.S200} ${space.S300}`,
});
globalTouchTarget(`${ShowMore} > button`, '22px');

export const Footer = style({
  ...strip,
  columnGap: space.S200,
  padding: `${space.S200} ${space.S300}`,
  borderBlockStart: `${borderWidth.B300} dashed ${color.Background.ContainerLine}`,
});

export const Empty = style({
  ...stack,
  alignItems: 'center',
  textAlign: 'center',
  rowGap: space.S200,
  padding: `${space.S700} ${space.S500}`,
});
