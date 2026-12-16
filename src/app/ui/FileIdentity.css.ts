import { createVar, fallbackVar, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { inDarkTheme } from '../preferences/themeNames';

export const artworkWidth = createVar();
const palette = (paper: string, fold: string, ink: string, strong = ink) => ({
  vars: { '--file-paper': paper, '--file-fold': fold, '--file-ink': ink, '--file-strong': strong },
});

export const Artwork = style({
  display: 'block',
  inlineSize: fallbackVar(artworkWidth, toRem(34)),
  flexShrink: 0,
  filter: 'drop-shadow(0 0.09375rem 0.09375rem rgb(48 42 94 / 9%))',
  ...palette(color.Surface.Container, color.Surface.ContainerLine, color.Surface.OnContainer),
  selectors: {
    '&[data-file-kind="archive"]': palette('#ebe7ff', '#aa97f4', '#7159da', '#5844bf'),
    '&[data-file-kind="pdf"]': palette('#ffe4df', '#f39990', '#e25950'),
    '&[data-file-kind="sheet"]': palette('#d5f6e8', '#79cfb1', '#159a77'),
    '&[data-file-kind="document"]': palette('#e0ecff', '#8eb9f2', '#3a78bf'),
    [inDarkTheme('&[data-file-kind="archive"]')]: palette(
      '#3c3369',
      '#7363aa',
      '#ab9afa',
      '#c4b6ff'
    ),
    [inDarkTheme('&[data-file-kind="pdf"]')]: palette('#602c32', '#b36363', '#ff8a7d'),
    [inDarkTheme('&[data-file-kind="sheet"]')]: palette('#14483b', '#377e68', '#63d7ab'),
    [inDarkTheme('&[data-file-kind="document"]')]: palette('#20385a', '#5074a6', '#8ebfff'),
  },
  '@media': {
    '(forced-colors: active)': {
      forcedColorAdjust: 'none',
      selectors: {
        '&&&&': palette('Canvas', 'CanvasText', 'CanvasText'),
      },
    },
  },
});

const ellipsis = { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } as const;

export const Name = style({
  display: 'grid',
  // Give the suffix its natural width before using the remaining space for the stem.
  gridTemplateColumns: 'minmax(0, 1fr) minmax(0, max-content)',
  inlineSize: 'fit-content',
  maxInlineSize: '100%',
  fontWeight: config.fontWeight.W600,
  ...ellipsis,
});
export const NameWarning = style({
  display: 'block',
  overflow: 'visible',
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
});
export const NamePart = style(ellipsis);

export const dividerInset = createVar();
export const FileDivider = style({
  position: 'relative',
  selectors: {
    [`& + &::before`]: {
      content: '""',
      position: 'absolute',
      insetBlockStart: 0,
      insetInline: `${fallbackVar(dividerInset, toRem(56))} ${toRem(12)}`,
      borderBlockStart: `1px solid ${color.Surface.ContainerLine}`,
      pointerEvents: 'none',
    },
  },
});
