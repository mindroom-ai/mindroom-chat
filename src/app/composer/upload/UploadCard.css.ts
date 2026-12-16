import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { artworkWidth, dividerInset } from '../../ui/FileIdentity.css';

export const UploadCard = style({
  minInlineSize: 0,
  paddingBlock: config.space.S100,
  paddingInline: toRem(6),
  vars: { [artworkWidth]: toRem(30), [dividerInset]: toRem(46) },
});

export const Row = style({ display: 'flex', alignItems: 'center', gap: toRem(10) });
export const Details = style({ flex: '1 1 auto', minInlineSize: 0 });
export const Extra = style({ marginInlineStart: toRem(40), paddingBlockEnd: config.space.S100 });

export const UploadCardError = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: config.space.S100,
  color: color.Critical.Main,
  minInlineSize: 0,
  overflowWrap: 'anywhere',
});

// A square thumbnail for an image upload, in the place of its file-type icon.
export const UploadCardPreview = style({
  flexShrink: 0,
  inlineSize: toRem(36),
  blockSize: toRem(36),
  objectFit: 'cover',
  borderRadius: config.radii.R300,
});

export const ProgressLine = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  columnGap: toRem(7),
  rowGap: toRem(2),
  fontVariantNumeric: 'tabular-nums',
});

export const Meter = style({
  flex: `0 1 ${toRem(88)}`,
  minInlineSize: toRem(26),
});

export const Remove = style({
  flexShrink: 0,
  minInlineSize: toRem(36),
  minBlockSize: toRem(36),
  paddingInline: 0,
  '@media': { '(pointer: coarse)': { minInlineSize: toRem(44), minBlockSize: toRem(44) } },
});
