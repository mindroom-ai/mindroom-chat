import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Note = style({
  display: 'block',
  paddingBottom: config.space.S300,
});

export const Empty = style({
  display: 'block',
  padding: `${config.space.S700} 0`,
  textAlign: 'center',
});

export const TableScroll = style({
  maxWidth: '100%',
  overflowX: 'auto',
  containerType: 'inline-size',
});

// Too narrow for seven columns: show the title, linked room, and a line of metadata.
const narrow = '(max-width: 40rem)';

export const Table = style({
  width: '100%',
  borderCollapse: 'collapse',
});

globalStyle(`${Table} th, ${Table} td`, {
  padding: `${config.space.S200} ${config.space.S300}`,
  textAlign: 'start',
  verticalAlign: 'middle',
  borderBottom: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
});

globalStyle(`${Table} th`, {
  fontWeight: 500,
  whiteSpace: 'nowrap',
});

// The dates stay on one line in the wide table only.
globalStyle(`${Table} td:nth-child(n + 6)`, {
  whiteSpace: 'nowrap',
  '@container': { [narrow]: { whiteSpace: 'normal' } },
});

globalStyle(`${Table}, ${Table} tbody`, {
  '@container': { [narrow]: { display: 'block' } },
});

// Keep column headers for assistive technology without repeating them on screen.
globalStyle(`${Table} thead`, {
  '@container': {
    [narrow]: {
      position: 'absolute',
      inlineSize: 1,
      blockSize: 1,
      overflow: 'hidden',
      clipPath: 'inset(50%)',
    },
  },
});

globalStyle(`${Table} tr`, {
  '@container': {
    [narrow]: {
      display: 'grid',
      gridTemplateColumns: 'auto minmax(0, 1fr) fit-content(50%)',
      gap: `${config.space.S100} ${config.space.S300}`,
      paddingBlock: config.space.S200,
      borderBottom: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
    },
  },
});

globalStyle(`${Table} td`, {
  '@container': {
    [narrow]: {
      display: 'block',
      gridColumn: '2 / -1',
      padding: 0,
      borderBottom: 'none',
      whiteSpace: 'normal',
      overflowWrap: 'anywhere',
    },
  },
});

globalStyle(`${Table} td:first-child`, {
  '@container': { [narrow]: { gridColumn: 1, gridRow: 1 } },
});

// Place the details control at the title's end without adding a table column.
const titleCell = `${Table} td:nth-child(2)`;
globalStyle(titleCell, {
  '@container': {
    [narrow]: { position: 'relative', paddingInlineEnd: toRem(44), alignContent: 'center' },
  },
});
globalStyle(`${titleCell} > button[aria-expanded]`, {
  display: 'none',
  '@container': {
    [narrow]: {
      display: 'inline-flex',
      position: 'absolute',
      insetBlockStart: 0,
      insetInlineEnd: 0,
    },
  },
});

// Keep the same cells on desktop. On narrow layouts, disclose the thread and creation time.
globalStyle(`${Table} tr:not([data-expanded]) td[data-label], ${Table} td:empty`, {
  '@container': { [narrow]: { display: 'none' } },
});
globalStyle(`${Table} td[data-label]::before`, {
  '@container': {
    [narrow]: {
      content: 'attr(data-label)',
      marginInlineEnd: config.space.S200,
      opacity: config.opacity.P400,
      fontSize: toRem(14),
    },
  },
});

globalStyle(`${Table} td:nth-child(5)`, {
  '@container': { [narrow]: { gridColumn: 2, opacity: config.opacity.P400 } },
});
globalStyle(`${Table} td:nth-child(6)`, {
  '@container': { [narrow]: { gridColumn: 3, textAlign: 'end', opacity: config.opacity.P400 } },
});

export const Link = style({
  padding: 0,
  border: 'none',
  background: 'none',
  color: 'inherit',
  textAlign: 'start',
  cursor: 'pointer',
  maxInlineSize: toRem(360),
  '@container': { [narrow]: { maxInlineSize: '100%', minBlockSize: toRem(24) } },
  // Generated titles hold long tokens; they wrap rather than run past the edge.
  overflowWrap: 'anywhere',
  selectors: {
    '&:hover, &:focus-visible': {
      textDecoration: 'underline',
    },
  },
});

globalStyle(`${Table} td:nth-child(3) ${Link}, ${Table} td:nth-child(4) ${Link}`, {
  '@container': { [narrow]: { textDecoration: 'underline', textUnderlineOffset: '0.15em' } },
});
