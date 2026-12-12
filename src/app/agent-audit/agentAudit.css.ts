import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';

const line = `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`;
const focusRing = { outline: `0.125rem solid ${color.Primary.Main}`, outlineOffset: '0.125rem' };
const wrap = { minInlineSize: 0, overflowWrap: 'anywhere' } as const;

export const Header = style({ gap: config.space.S200 });
export const HeaderIcon = style({ flexShrink: 0 });

export const Activity = style({
  display: 'grid',
  gap: '1rem',
  paddingBlockEnd: '1.5rem',
  ...wrap,
});

export const Filters = style({
  display: 'grid',
  gap: '0.75rem',
  paddingBlockEnd: '1rem',
  borderBlockEnd: line,
});

export const FilterGrid = style({
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))',
  gap: '0.75rem',
});

export const Field = style({
  display: 'grid',
  gap: '0.25rem',
  minInlineSize: 0,
  alignContent: 'start',
  fontSize: config.fontSize.T300,
  fontWeight: config.fontWeight.W500,
});

export const Control = style({
  inlineSize: '100%',
  minInlineSize: 0,
  minBlockSize: '2.5rem',
  paddingBlock: '0.375rem',
  paddingInline: '0.5rem',
  border: line,
  borderRadius: config.radii.R300,
  font: 'inherit',
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
  selectors: {
    '&:focus-visible': focusRing,
    '&[aria-invalid="true"]': { borderColor: color.Critical.Main },
  },
});

export const Inline = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  gap: '0.5rem',
});

export const State = style({
  display: 'flex',
  alignItems: 'center',
  gap: '0.5rem',
  paddingBlock: '0.75rem',
  color: color.SurfaceVariant.OnContainer,
});

export const Error = style({ color: color.Critical.Main });

export const List = style({
  listStyle: 'none',
  display: 'grid',
  gap: '0.5rem',
  marginBlock: 0,
  paddingInline: 0,
});

export const ActionRow = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr) auto',
  alignItems: 'center',
  gap: '0.75rem',
  inlineSize: '100%',
  paddingBlock: '0.75rem',
  paddingInline: '0.875rem',
  border: line,
  borderRadius: config.radii.R400,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  font: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
  transition: 'background-color 120ms ease',
  selectors: {
    '&:hover': { backgroundColor: color.Surface.ContainerHover },
    '&:focus-visible': focusRing,
  },
  '@media': {
    '(max-width: 60em)': { gridTemplateColumns: 'minmax(0, 1fr)' },
    '(prefers-reduced-motion: reduce)': { transition: 'none' },
  },
});

export const ActionText = style({ display: 'grid', gap: '0.375rem', ...wrap });
export const ActionMeta = style({
  display: 'grid',
  justifyItems: 'end',
  gap: '0.375rem',
  color: color.SurfaceVariant.OnContainer,
  fontSize: config.fontSize.T200,
  '@media': { '(max-width: 60em)': { justifyItems: 'start' } },
});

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
