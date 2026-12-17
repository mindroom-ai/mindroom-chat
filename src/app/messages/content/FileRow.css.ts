import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../../ui/styles/corners';
import { glassOutline, glassSurface } from '../../ui/styles/Glass.css';

export const FileCard = style([
  glassSurface({ level: 'panel', variant: 'SurfaceVariant' }),
  {
    minInlineSize: 0,
    borderRadius: corner.composer,
    color: color.SurfaceVariant.OnContainer,
  },
]);

const compactInlineSize = '29rem';

export const CompactFileCard = style({
  inlineSize: compactInlineSize,
  maxInlineSize: '100%',
});

export const FileRow = style({
  display: 'flex',
  alignItems: 'center',
  flexWrap: 'wrap',
  justifyContent: 'flex-end',
  columnGap: config.space.S200,
  rowGap: config.space.S100,
  paddingBlock: config.space.S200,
  paddingInline: `${config.space.S300} ${config.space.S200}`,
});

// Only the drawer needs the extra width. Keep the row's actions at their collapsed positions.
globalStyle(`${CompactFileCard} > ${FileRow}`, { maxInlineSize: compactInlineSize });

export const FileIdentity = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(10),
  // Keep a readable name alongside the whole action cluster; only exceptionally narrow rows wrap.
  flex: '1 1 6rem',
  minInlineSize: 0,
});

export const FileInfo = style({
  minInlineSize: 0,
  display: 'flex',
  flexDirection: 'column',
  rowGap: toRem(2),
});

// The whole group moves together if a narrow pane or Page Zoom leaves too little room.
globalStyle(`${FileRow} [data-file-actions]`, { maxInlineSize: '100%', flexWrap: 'wrap' });
globalStyle(`${FileRow} [data-file-actions] > button`, {
  minInlineSize: toRem(36),
  minBlockSize: toRem(36),
  '@media': { '(pointer: coarse)': { minInlineSize: toRem(44), minBlockSize: toRem(44) } },
});

export const FilePreview = style({
  overflow: 'hidden',
  borderEndStartRadius: corner.composer,
  borderEndEndRadius: corner.composer,
});

// Width follows the mounted inline drawer (including loading), not the file type.
globalStyle(`${CompactFileCard}:has(> ${FilePreview})`, { inlineSize: '100%' });

export const FilePreviewLoading = style({
  display: 'grid',
  placeItems: 'center',
  // Five code lines plus the toolbar.
  blockSize: toRem(140),
  borderBlockStart: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
});

// Pinned and search previews outline their file card; the line stays when glass is off.
export const FileRowOutlined = glassOutline;
