import {
  createVar,
  globalStyle,
  keyframes,
  style,
  type GlobalStyleRule,
} from '@vanilla-extract/css';
import { color, toRem } from 'folds';
import { ButtonFace } from '../ui/kit/Button.css';
import { MIN_TARGET } from '../ui/styles/touchTarget';

/**
 * The widget's own colors: the label, fill and separator colors of a Mac panel in the light and
 * the dark appearance, with MindRoom's purple as the accent. The window floats over other apps, so
 * it follows the system's appearance and not the theme picked in the app.
 */
const ink = createVar();
const dim = createVar();
const faint = createVar();
const rule = createVar();
const fill = createVar();
const press = createVar();
const pick = createVar();
const paper = createVar();
const face = createVar();
const bezel = createVar();
const accent = createVar();
const roomHighlight = createVar();
const roomGlyph = createVar();
const alert = createVar();
const caution = createVar();
/** What sits on a solid accent, such as the send arrow or the resolved-thread check. */
const onAccent = '#FFFFFF';
const tint = (base: string, percent: number, blend = 'transparent') =>
  `color-mix(in srgb, ${base} ${percent}%, ${blend})`;
const focusColor = tint(accent, 45);

// Quiet Glass fields and buttons inherit this palette instead of the app's Folds theme.
const kitColors = {
  [color.Background.Container]: face,
  [color.Surface.ContainerHover]: fill,
  [color.Surface.ContainerLine]: rule,
  [color.Surface.OnContainer]: ink,
  [color.SurfaceVariant.Container]: fill,
  [color.SurfaceVariant.ContainerHover]: pick,
  [color.SurfaceVariant.ContainerActive]: press,
  [color.Primary.Main]: accent,
  [color.Primary.MainHover]: tint(accent, 93, 'black'),
  [color.Primary.MainActive]: tint(accent, 85, 'black'),
  [color.Primary.OnMain]: onAccent,
  [color.Critical.Main]: alert,
  [color.Other.FocusRing]: focusColor,
};

const lightColors = {
  ...kitColors,
  [paper]: '#F5F5F5',
  [ink]: 'rgba(0, 0, 0, 0.85)',
  [dim]: 'rgba(0, 0, 0, 0.56)',
  [faint]: 'rgba(0, 0, 0, 0.36)',
  [rule]: 'rgba(0, 0, 0, 0.1)',
  [fill]: 'rgba(0, 0, 0, 0.06)',
  [press]: 'rgba(0, 0, 0, 0.12)',
  [pick]: 'rgba(0, 0, 0, 0.09)',
  [face]: '#FFFFFF',
  [bezel]: `0 0 0 ${toRem(1)} rgba(0, 0, 0, 0.07), 0 ${toRem(1)} ${toRem(2)} rgba(0, 0, 0, 0.14)`,
  [accent]: '#694CCD',
  [roomHighlight]: tint(accent, 15),
  [roomGlyph]: accent,
  [alert]: '#D70015',
  [caution]: '#C93400',
};

const darkColors = {
  ...kitColors,
  [paper]: '#262626',
  [ink]: 'rgba(255, 255, 255, 0.86)',
  [dim]: 'rgba(255, 255, 255, 0.58)',
  [faint]: 'rgba(255, 255, 255, 0.34)',
  [rule]: 'rgba(255, 255, 255, 0.1)',
  [fill]: 'rgba(255, 255, 255, 0.09)',
  [press]: 'rgba(255, 255, 255, 0.18)',
  [pick]: 'rgba(255, 255, 255, 0.12)',
  [face]: 'rgba(255, 255, 255, 0.12)',
  [bezel]: `0 0 0 ${toRem(1)} rgba(255, 255, 255, 0.06), 0 ${toRem(1)} ${toRem(
    2
  )} rgba(0, 0, 0, 0.3)`,
  [accent]: '#7860E0',
  [roomHighlight]: tint(accent, 23),
  // Keep the check and sigil legible over the lavender tint.
  [roomGlyph]: '#B6A5FF',
  [alert]: '#FF6961',
  [caution]: '#FFB340',
};

/** The two layouts the widget is built of: a column, and a row centred across. */
const stack = { flexFlow: 'column nowrap', display: 'flex' } as const;
const strip = { alignItems: 'center', display: 'flex', flexFlow: 'row nowrap' } as const;
/** A part that takes the rest of the column and may shrink below its content. */
const grow = { flexGrow: 1, minBlockSize: 0 } as const;
/** One line of text that ends in an ellipsis where it runs out of room. */
const oneLine = { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } as const;
const flat = { padding: 0, background: 'transparent', border: 0 } as const;
/** A control drawn as plain text, which the widget's own styles then shape. */
const bare = { color: 'inherit', ...flat, font: 'inherit', cursor: 'inherit' } as const;
/** Text the person may select and copy, in a window whose labels are not selectable. */
const selectable = { cursor: 'text', userSelect: 'text', WebkitUserSelect: 'text' } as const;

const hairline = `${toRem(1)} solid ${rule}`;
/** The keyboard focus, as the Mac draws it: a soft ring of the accent around the control. */
const ring = `0 0 0 ${toRem(3)} ${focusColor}`;
/** Under the ring and the selected row's fill: an outline only forced colors draw. */
const forcedOutline = `${toRem(2)} solid transparent`;
const focusRing = { outline: forcedOutline, boxShadow: ring } as const;

/**
 * The whole window: no card around it, and only the list scrolls. Its labels behave as a Mac
 * app's do: the system font, an arrow for a pointer, nothing selectable but the text itself.
 */
export const Page = style({
  ...stack,
  ...grow,
  vars: lightColors,
  colorScheme: 'light',
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Inter Variable', system-ui, sans-serif",
  fontSize: toRem(13),
  color: ink,
  lineHeight: toRem(17),
  overflow: 'hidden',
  backgroundColor: paper,
  cursor: 'default',
  userSelect: 'none',
  WebkitUserSelect: 'none',
  // The weight the system draws its own text with; the app thins its text.
  WebkitFontSmoothing: 'auto',
  '@media': { '(prefers-color-scheme: dark)': { vars: darkColors, colorScheme: 'dark' } },
});

/**
 * When the native window uses system vibrancy (macOS), the system's material is the background,
 * behind a web view that draws none: neither the page nor the document the theme paints
 * (applyThemeToDom, inline) covers it.
 */
globalStyle(
  `${Page}[data-vibrancy], html:has(${Page}[data-vibrancy]), html:has(${Page}[data-vibrancy]) body`,
  {
    backgroundColor: 'transparent !important',
  }
);

/**
 * The window has no title bar: its header is the page's, from the window's top edge, and its text
 * stays at 100% whatever page zoom the main app has.
 */
globalStyle(`html:has(${Page}[data-native])`, {
  fontSize: '100% !important',
  vars: { '--app-inset-top': '0px' },
});
globalStyle(`html:has(${Page}[data-native]) #root`, { paddingBlockStart: 0 });

export const Muted = style({ color: dim });

export const Failure = style({ color: alert });

/** "MindRoom is not open" and "Sign in to MindRoom", in the middle of the window. */
export const Notice = style({
  ...stack,
  ...grow,
  alignItems: 'center',
  rowGap: toRem(12),
  justifyContent: 'center',
  paddingBlock: toRem(24),
  textAlign: 'center',
  paddingInline: toRem(16),
  color: dim,
});

export const NoticeText = style({ marginBlock: 0 });

/**
 * The window's title bar, with the room as its title. The window is dragged by it in the desktop
 * app: nothing in it but the room's button may take the mouse down for itself.
 */
export const Header = style({
  ...strip,
  blockSize: toRem(34),
  justifyContent: 'center',
  paddingInline: toRem(12),
  flexShrink: 0,
});

/** The room, as a title that opens a menu: its sigil, its name and a chevron. */
export const RoomButton = style({
  ...bare,
  ...strip,
  columnGap: toRem(4),
  minInlineSize: 0,
  paddingBlock: toRem(2),
  borderRadius: toRem(6),
  paddingInline: toRem(7),
  fontWeight: 600,
  lineHeight: toRem(18),
  selectors: {
    '&:hover': { backgroundColor: fill },
    '&:active, &[aria-expanded="true"]': { backgroundColor: press },
  },
  ':focus-visible': focusRing,
});

globalStyle(`${Page}[data-native] ${Header}, ${Page}[data-native] ${Notice}`, {
  WebkitAppRegion: 'drag',
} as unknown as GlobalStyleRule);
globalStyle(
  `${Page}[data-native] ${RoomButton}, ${Page}[data-native] ${Header} button, ${Page}[data-native] ${Notice} button`,
  {
    WebkitAppRegion: 'no-drag',
  } as unknown as GlobalStyleRule
);

export const RoomName = style({ ...oneLine, minInlineSize: 0 });

export const Chevron = style({ flexShrink: 0, color: dim });

/** The entry: its images, the field with its buttons, and what became of the send. */
export const EntryBlock = style({ ...stack, flexShrink: 0, borderBlockEnd: hairline });

export const Entry = style({
  ...stack,
  rowGap: toRem(8),
  paddingBlockStart: toRem(2),
  paddingInline: toRem(14),
  paddingBlockEnd: toRem(11),
});

export const EntryRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'flex-start',
  columnGap: toRem(8),
});

const entryHeight = toRem(34);
const touchEntryHeight = `max(${MIN_TARGET}, ${toRem(44)})`;
const entryLineHeight = toRem(20);
const centerEntryLine = (height: string) => `calc((${height} - ${entryLineHeight}) / 2)`;

export const EntryField = style({
  ...selectable,
  fieldSizing: 'content',
  maxBlockSize: toRem(134),
  '::placeholder': { color: faint },
  selectors: {
    // Beat the kit's font and multiline sizing without replacing the inset chrome.
    '&&&&': {
      resize: 'none',
      lineHeight: entryLineHeight,
      fontSize: toRem(14),
      paddingBlock: centerEntryLine(entryHeight),
      minBlockSize: entryHeight,
    },
  },
  '@media': {
    '(pointer: coarse)': {
      selectors: {
        '&&&&': { minBlockSize: touchEntryHeight, paddingBlock: centerEntryLine(touchEntryHeight) },
      },
    },
  },
});

export const EntryTools = style({
  ...strip,
  minBlockSize: entryHeight,
  columnGap: toRem(4),
  '@media': { '(pointer: coarse)': { minBlockSize: touchEntryHeight } },
});

export const EntryButton = style({
  selectors: { '&&': { inlineSize: toRem(26), minBlockSize: toRem(26), paddingInline: 0 } },
  '@media': {
    '(pointer: coarse)': {
      selectors: { '&&&': { inlineSize: touchEntryHeight, minBlockSize: touchEntryHeight } },
    },
  },
});

globalStyle(`${EntryButton} > ${ButtonFace}`, {
  '@media': { '(pointer: coarse)': { inlineSize: toRem(32), minInlineSize: 0, paddingInline: 0 } },
});

export const ToolButton = style([EntryButton, { selectors: { '&&': { color: dim } } }]);

export const IdleSendButton = style([
  EntryButton,
  {
    // The kit's Soft highlight follows the app theme, not the system appearance of this panel.
    '@media': {
      '(prefers-color-scheme: dark)': {
        selectors: { '&:not(:focus-visible)': { boxShadow: 'none' } },
      },
    },
  },
]);

/** Sending, a failed send or a failed screenshot, under the field. */
export const Status = style({
  ...strip,
  gap: toRem(8),
  flexWrap: 'wrap',
  paddingInline: toRem(14),
  fontSize: toRem(12),
  paddingBlockEnd: toRem(9),
});

export const Attachments = style({ ...strip, gap: toRem(6), flexWrap: 'wrap' });

/** An image of the entry: its name on a fill, with a remove button. */
export const Attachment = style({
  ...strip,
  columnGap: toRem(4),
  maxInlineSize: '100%',
  paddingInlineStart: toRem(7),
  fontSize: toRem(12),
  borderRadius: toRem(6),
  paddingInlineEnd: toRem(1),
  backgroundColor: fill,
});

export const AttachmentName = style({ ...oneLine, minInlineSize: 0 });

export const AttachmentRemove = style({
  ...bare,
  display: 'grid',
  placeItems: 'center',
  inlineSize: toRem(20),
  blockSize: toRem(20),
  borderRadius: toRem(5),
  color: dim,
  selectors: {
    '&:hover:not(:disabled)': { backgroundColor: fill },
    '&:active:not(:disabled)': { backgroundColor: press },
    '&:disabled': { opacity: 0.45 },
  },
  ':focus-visible': focusRing,
});

/** The keys of the part of the widget that has the focus, at the window's foot. */
export const Footer = style({
  ...strip,
  color: dim,
  flexWrap: 'wrap',
  gap: `${toRem(4)} ${toRem(12)}`,
  flexShrink: 0,
  paddingBlock: toRem(7),
  paddingInline: toRem(14),
  fontSize: toRem(11),
  borderBlockStart: hairline,
  lineHeight: toRem(16),
});

export const Hint = style({ ...strip, columnGap: toRem(4) });

/** A key, written as the Mac's menus write it, on a fill. */
export const Key = style({
  display: 'inline-block',
  minInlineSize: toRem(16),
  boxSizing: 'border-box',
  paddingInline: toRem(4),
  borderRadius: toRem(4),
  font: 'inherit',
  backgroundColor: fill,
  textAlign: 'center',
  unicodeBidi: 'isolate',
  whiteSpace: 'nowrap',
});

/** The room's threads, or the rooms to pick from; the one part of the window that scrolls. */
export const List = style({ ...stack, ...grow, overflowY: 'auto', paddingBlock: toRem(5) });

export const Empty = style({
  marginBlock: 0,
  paddingBlock: toRem(24),
  color: dim,
  paddingInline: toRem(14),
  textAlign: 'center',
});

/**
 * A thread: its leading mark beside its lines, the peek under them. The selected row is the one
 * with the focus in it, on a rounded fill set in from the window's edges.
 */
export const Item = style({
  display: 'grid',
  gridTemplateColumns: `${toRem(16)} minmax(0, 1fr)`,
  columnGap: toRem(9),
  marginInline: toRem(6),
  paddingBlock: toRem(6),
  borderRadius: toRem(8),
  paddingInline: toRem(8),
  selectors: { '&:focus-within': { backgroundColor: pick, outline: forcedOutline } },
});

/** The leading mark: a ring for an open thread, a filled check for a resolved one. */
export const Mark = style({
  ...bare,
  display: 'grid',
  placeItems: 'center',
  // The check is 1em.
  fontSize: toRem(10),
  inlineSize: toRem(16),
  marginBlockStart: toRem(0.5),
  blockSize: toRem(16),
  borderRadius: '50%',
  border: `${toRem(1.5)} solid ${faint}`,
  selectors: {
    '&:hover:not(:disabled)': { borderColor: dim },
    '&:active:not(:disabled)': { backgroundColor: press },
    '&:disabled': { opacity: 0.5 },
  },
  ':focus-visible': focusRing,
});

/** A pinned thread's mark: the pin, where the circle that resolves would be. */
export const MarkPinned = style({ color: dim, borderColor: 'transparent' });

export const MarkResolved = style({
  color: onAccent,
  borderColor: accent,
  backgroundColor: accent,
  selectors: {
    '&&:hover:not(:disabled)': { borderColor: accent },
    '&&:active:not(:disabled)': { backgroundColor: accent, filter: 'brightness(0.88)' },
  },
});

/** The row's two lines: the button that selects the thread and peeks at it. */
export const Row = style({ ...stack, position: 'relative', minInlineSize: 0, outline: 'none' });

/** A thread resolved in the last day, dimmed under the open ones. */
export const Resolved = style({ opacity: 0.6 });

/** "Resolved", for a screen reader: the eye has the check and the dimming. */
export const Unseen = style({
  position: 'absolute',
  inlineSize: toRem(1),
  clipPath: 'inset(50%)',
  blockSize: toRem(1),
  overflow: 'hidden',
  whiteSpace: 'nowrap',
});

/** The first line: the title, and at its end what the thread is doing and when it last moved. */
export const RowHead = style({ ...strip, columnGap: toRem(8) });

export const RowTitle = style({ ...oneLine, flexGrow: 1, minInlineSize: 0, fontWeight: 500 });

export const RowLine = style({
  ...oneLine,
  fontSize: toRem(12),
  color: dim,
  lineHeight: toRem(16),
});

export const RowMeta = style({
  ...strip,
  flexShrink: 0,
  columnGap: toRem(5),
  blockSize: toRem(17),
  color: dim,
  fontSize: toRem(11),
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
});

/** An answer nobody read yet: the dot Mail puts on an unread message. */
export const UnreadDot = style({
  inlineSize: toRem(8),
  borderRadius: '50%',
  blockSize: toRem(8),
  backgroundColor: accent,
});

/** An approval or a question that waits for the person. */
export const NeedsYou = style({ color: caution, fontWeight: 600 });

const turn = keyframes({ to: { transform: 'rotate(1turn)' } });

/** While an agent streams: the system's spinner, eight spokes that step around. */
export const Spinner = style({
  inlineSize: toRem(12),
  fill: 'currentColor',
  blockSize: toRem(12),
  animation: `${turn} 0.8s steps(8) infinite`,
  '@media': { '(prefers-reduced-motion: reduce)': { animation: 'none' } },
});

export const RowError = style({
  gridColumn: 2,
  marginBlock: `${toRem(4)} 0`,
  fontSize: toRem(12),
  color: alert,
});

/** Under the row's title: the newest reply in full, its buttons and the reply field. */
export const Peek = style({
  ...stack,
  gridColumn: 2,
  rowGap: toRem(8),
  marginBlockStart: toRem(3),
  paddingBlockEnd: toRem(2),
  // Actions need their full block reach even without an answer or a reply field.
  '@media': { '(pointer: coarse)': { marginBlockStart: toRem(6), paddingBlockEnd: toRem(6) } },
});

export const Answer = style({
  ...selectable,
  marginBlock: 0,
  whiteSpace: 'pre-wrap',
  lineHeight: toRem(18),
  overflowWrap: 'anywhere',
});

/** Who answered, on a line of its own over the answer. */
export const Sender = style({
  display: 'block',
  fontSize: toRem(11),
  color: dim,
  fontWeight: 600,
  lineHeight: toRem(16),
});

export const PeekActions = style({
  ...strip,
  columnGap: toRem(6),
  rowGap: toRem(6),
  flexWrap: 'wrap',
  '@media': { '(pointer: coarse)': { rowGap: toRem(12) } },
});

/** A small push button, as AppKit draws one, for the notice. */
export const SmallButton = style({
  ...bare,
  paddingBlock: toRem(3),
  borderRadius: toRem(6),
  paddingInline: toRem(10),
  fontSize: toRem(12),
  backgroundColor: face,
  fontWeight: 500,
  lineHeight: toRem(16),
  boxShadow: bezel,
  selectors: {
    '&:active:not(:disabled)': { backgroundColor: press },
    '&:disabled': { opacity: 0.45 },
    '&:focus-visible': { outline: forcedOutline, boxShadow: `${bezel}, ${ring}` },
  },
});

export const ReplyField = style({
  ...selectable,
  '@media': { 'not (pointer: coarse)': { selectors: { '&&': { minBlockSize: toRem(28) } } } },
});

export const Search = style({
  paddingBlock: toRem(8),
  paddingInline: toRem(14),
  borderBlockEnd: hairline,
});

/**
 * A room to pick. The highlighted one sits on a soft tint of the accent, inside
 * an outline that only forced colors paint.
 */
export const Option = style({
  ...strip,
  columnGap: toRem(7),
  marginInline: toRem(6),
  paddingBlock: toRem(5),
  borderRadius: toRem(6),
  paddingInline: toRem(8),
  selectors: {
    '&[aria-selected="true"]': {
      backgroundColor: roomHighlight,
      outline: forcedOutline,
    },
  },
});

/** The `#` of a room and the `@` of a direct chat, before its name. */
export const Sigil = style({
  color: dim,
  fontWeight: 500,
  selectors: { [`${Option}[aria-selected="true"] &`]: { color: roomGlyph } },
});

export const OptionName = style({ ...oneLine, flexGrow: 1, minInlineSize: 0 });

/** The check of the room entries go to now. */
export const OptionCurrent = style({ flexShrink: 0, color: roomGlyph });
