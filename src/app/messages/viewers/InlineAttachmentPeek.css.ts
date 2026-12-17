import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

const line = `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`;
const focusInset = {
  outline: `${config.borderWidth.B600} solid ${color.Other.FocusRing}`,
  outlineOffset: `calc(-1 * ${config.borderWidth.B600})`,
};

export const Peek = style({
  borderBlockStart: line,
  minInlineSize: 0,
});

export const Page = style({
  maxBlockSize: toRem(184),
  overflow: 'hidden',
  selectors: {
    '&[data-clipped]': {
      maskImage: 'linear-gradient(to bottom, black calc(100% - 1rem), transparent)',
    },
  },
});

export const TableViewport = style({
  overflowX: 'auto',
  overflowY: 'hidden',
  maxBlockSize: '12rem',
  selectors: { '&:focus-visible': focusInset },
});

export const Table = style({
  borderCollapse: 'collapse',
  minInlineSize: '100%',
  fontSize: toRem(13),
  lineHeight: '1.25rem',
});

globalStyle(`${Table} th, ${Table} td`, {
  textAlign: 'start',
  paddingBlock: config.space.S100,
  paddingInline: config.space.S300,
  borderBlockEnd: line,
});
globalStyle(`${Table} :is(th, td):not(:last-child)`, { borderInlineEnd: line });
globalStyle(`${Table} th`, {
  backgroundColor: color.SurfaceVariant.Container,
  fontWeight: config.fontWeight.W600,
});
globalStyle(`${Table} bdi`, {
  display: 'block',
  maxInlineSize: '28ch',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const Footer = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S100,
  paddingBlock: config.space.S100,
  paddingInline: config.space.S300,
});

export const FullView = style({
  marginInlineStart: 'auto',
  selectors: { '&:focus-visible': focusInset },
});
