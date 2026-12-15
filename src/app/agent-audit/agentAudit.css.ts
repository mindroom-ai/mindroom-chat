import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { globalTouchTarget } from '../ui/styles/touchTarget';

const line = `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`;
const focusRing = { outline: `0.125rem solid ${color.Primary.Main}`, outlineOffset: '0.125rem' };
const wrap = { minInlineSize: 0, overflowWrap: 'anywhere' } as const;

export const Header = style({ gap: config.space.S200 });
export const HeaderIcon = style({ flexShrink: 0 });

export const Content = style({ maxInlineSize: '56rem', inlineSize: '100%', marginInline: 'auto' });
export const Activity = style({
  display: 'grid',
  gap: '1rem',
  containerType: 'inline-size',
  paddingBlockEnd: '1.5rem',
  ...wrap,
});

export const Filters = style({
  display: 'grid',
  gap: '0.75rem',
  paddingBlockEnd: '1rem',
  borderBlockEnd: line,
});

export const Inline = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '0.5rem',
});

export const Toolbar = style([Inline, { justifyContent: 'space-between' }]);
export const Search = style({ flex: '1 1 8rem', maxInlineSize: '28rem', minInlineSize: 0 });
export const WrapButton = style({
  whiteSpace: 'normal',
  lineHeight: 1.2,
  paddingBlock: '0.25rem',
  ...wrap,
});
export const Refresh = style({ paddingInline: '0.5rem', minInlineSize: '2rem' });
export const Origin = style({
  marginBlock: 0,
  color: color.SurfaceVariant.OnContainer,
  fontSize: config.fontSize.T300,
  ...wrap,
});

export const Toggle = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: '0.625rem',
  padding: '0.25rem 0.625rem',
  minBlockSize: '2.25rem',
  color: color.Surface.OnContainer,
  backgroundColor: color.SurfaceVariant.Container,
  border: line,
  borderRadius: config.radii.R300,
  fontSize: config.fontSize.T300,
  fontWeight: config.fontWeight.W600,
  cursor: 'pointer',
  ...wrap,
});
globalTouchTarget(`${Toggle} > [role="switch"]`, '0px');
globalStyle(`${Toggle} > [role="switch"]`, { flexShrink: 0 });

export const FilterGrid = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))',
  alignItems: 'start',
  gap: '0.75rem',
  paddingBlock: '0.75rem',
});

export const State = style({
  display: 'flex',
  alignItems: 'center',
  gap: '0.5rem',
  paddingBlock: '0.75rem',
  color: color.SurfaceVariant.OnContainer,
});

export const Error = style({ color: color.Critical.Main });
export const Timeline = style({ display: 'grid', gap: '1.25rem' });
export const Day = style({
  display: 'flex',
  alignItems: 'center',
  gap: '0.75rem',
  marginBlock: '0 0.375rem',
  fontSize: config.fontSize.T300,
  fontWeight: config.fontWeight.W600,
  color: color.SurfaceVariant.OnContainer,
  '::after': { content: '', borderBlockEnd: line, flex: '1 1 1.5rem' },
});

export const List = style({ listStyle: 'none', marginBlock: 0, paddingInline: 0 });
export const TimelineItem = style({ position: 'relative' });
globalStyle(`${List} > ${TimelineItem}:not(:last-child)::before`, {
  content: '',
  position: 'absolute',
  insetBlock: '1.5rem -1.5rem',
  insetInlineStart: '1.375rem',
  borderInlineStart: line,
  pointerEvents: 'none',
});

export const ActionRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) 6rem',
  columnGap: '0.25rem',
  alignItems: 'center',
  borderRadius: config.radii.R400,
  selectors: { '&:hover, &:focus-within': { backgroundColor: color.Surface.ContainerHover } },
  '@container': {
    '(max-width: 13rem)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  },
});

export const ActionButton = style({
  position: 'relative',
  display: 'grid',
  gridTemplateColumns: '2rem minmax(0, 1fr) fit-content(13rem)',
  alignItems: 'start',
  gap: '0.625rem',
  inlineSize: '100%',
  minBlockSize: '2.75rem',
  padding: '0.5rem 0.375rem',
  border: 0,
  borderRadius: config.radii.R400,
  background: 'transparent',
  color: color.Surface.OnContainer,
  font: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
  selectors: { '&:focus-visible': focusRing },
  '@container': {
    '(max-width: 36rem)': {
      gridTemplateColumns: '2rem minmax(0, 1fr)',
      columnGap: '0.5rem',
      rowGap: '0.125rem',
      selectors: { '&:only-child': { gridColumn: '1 / -1' } },
    },
  },
});

export const Marker = style({
  display: 'grid',
  placeItems: 'center',
  blockSize: '2rem',
  borderRadius: config.radii.R400,
  background: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  selectors: {
    '&[data-tone="critical"]': {
      background: color.Critical.Container,
      color: color.Critical.OnContainer,
    },
    '&[data-tone="warning"]': {
      background: color.Warning.Container,
      color: color.Warning.OnContainer,
    },
    '&[data-tone="primary"]': {
      background: color.Primary.Container,
      color: color.Primary.OnContainer,
    },
  },
});
export const ActionText = style({ display: 'grid', alignSelf: 'center', gap: '0.125rem', ...wrap });
export const Headline = style({
  display: 'flex',
  alignItems: 'start',
  gap: '0.375rem',
  lineHeight: 1.4,
  fontSize: config.fontSize.T400,
});
export const Dot = style({ color: color.SurfaceVariant.OnContainer });
export const Context = style({
  color: color.SurfaceVariant.OnContainer,
  fontSize: config.fontSize.T300,
});
export const ThreadTitle = style({ fontWeight: config.fontWeight.W500 });
const directionalArrow = style({
  flex: 'none',
  selectors: { '&:dir(rtl)': { transform: 'scaleX(-1)' } },
});
export const JumpArrow = style([
  directionalArrow,
  { '@container': { '(max-width: 24rem)': { display: 'none' } } },
]);
export const ContextChevron = style([directionalArrow, { verticalAlign: 'middle' }]);
export const ToolName = style({ fontFamily: 'var(--font-mono)' });
export const ExpandMark = style({ flex: 'none', marginBlockStart: '0.25rem' });
globalStyle(`${ActionButton}[aria-expanded="true"] ${ExpandMark}`, { transform: 'rotate(180deg)' });
export const ActionMeta = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) max-content',
  alignItems: 'start',
  gap: '0.25rem 0.5rem',
  paddingBlockStart: '0.125rem',
  color: color.SurfaceVariant.OnContainer,
  fontSize: config.fontSize.T200,
  ...wrap,
  '@container': { '(max-width: 36rem)': { gridColumn: 2, display: 'flex', flexWrap: 'wrap' } },
});
export const ActionTags = style([
  Inline,
  { gap: '0.25rem 0.5rem', justifyContent: 'end', ...wrap },
]);
export const ActionTime = style({
  fontVariantNumeric: 'tabular-nums',
  '@container': { '(max-width: 36rem)': { order: -1 } },
});
export const Jump = style([
  WrapButton,
  {
    justifySelf: 'end',
    marginInlineEnd: '0.375rem',
    '@container': {
      '(max-width: 36rem)': { alignSelf: 'end', marginBlockEnd: '0.375rem' },
    },
  },
]);
globalStyle(`${Jump} > span`, wrap);
export const Calls = style([
  List,
  {
    marginInlineStart: '2.875rem',
    paddingInlineStart: '0.5rem',
    borderInlineStart: line,
  },
]);

export const DetailTitle = style({ flexGrow: 1 });
export const Detail = style({
  display: 'grid',
  gap: '1rem',
  paddingBlock: '0.75rem 1.25rem',
  paddingInline: '1rem',
  ...wrap,
});
export const DetailFields = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10rem), 1fr))',
  gap: '0.75rem',
  marginBlock: 0,
  fontSize: config.fontSize.T300,
});
globalStyle(`${DetailFields} dt`, { fontWeight: config.fontWeight.W600 });
globalStyle(`${DetailFields} dd`, { marginInline: 0, color: color.SurfaceVariant.OnContainer });

export const Preview = style({ display: 'grid', gap: '0.375rem', ...wrap });
export const Code = style({
  marginBlock: 0,
  paddingBlock: '0.625rem',
  paddingInline: '0.75rem',
  border: line,
  borderRadius: config.radii.R300,
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
  fontSize: '0.875rem',
  whiteSpace: 'pre-wrap',
  ...wrap,
});
