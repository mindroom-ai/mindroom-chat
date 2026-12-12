import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';
import { PdfViewerFallbackCard, PdfViewerHeader } from '../../messages/viewers/PdfViewer.css';

export const panel = style({ position: 'relative' });
export const body = style({
  display: 'grid',
  alignContent: 'start',
  gap: config.space.S300,
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
});
export const stack = style({ display: 'grid', gap: config.space.S200, minInlineSize: 0 });
export const row = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
  minInlineSize: 0,
});
export const list = style({
  display: 'grid',
  gap: config.space.S200,
  listStyle: 'none',
  padding: 0,
  margin: 0,
});
export const card = style({
  display: 'grid',
  gap: config.space.S200,
  padding: config.space.S300,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  borderRadius: config.radii.R300,
  overflowWrap: 'anywhere',
});
export const notice = style({ padding: config.space.S300, overflowWrap: 'anywhere' });
export const quota = style({
  paddingInline: config.space.S400,
  display: 'grid',
  gap: config.space.S100,
});
export const progress = style({ inlineSize: '100%', blockSize: '0.45rem' });
export const drop = style({
  display: 'grid',
  placeItems: 'center',
  position: 'absolute',
  inset: 0,
  zIndex: 1,
  background: color.Surface.Container,
  color: color.Surface.OnContainer,
  border: `0.125rem dashed ${color.Primary.Main}`,
  pointerEvents: 'none',
});
export const frame = style({
  border: 0,
  display: 'block',
  inlineSize: '100%',
  blockSize: '100%',
  minBlockSize: '12rem',
});
export const media = style({ display: 'block', inlineSize: '100%', maxBlockSize: '100%' });
export const viewer = style({ flex: '1 1 auto', minBlockSize: 0, minInlineSize: 0 });
export const markdown = style({
  padding: config.space.S300,
  overflowWrap: 'anywhere',
  lineHeight: 1.55,
});

export const strip = style({ paddingInline: config.space.S400, paddingBlock: config.space.S200 });
export const uploads = style([
  stack,
  strip,
  { justifyItems: 'start', selectors: { '&:empty': { display: 'none' } } },
]);

// Keep PdfViewer's Back and native Open controls, but route Download through FileDownload.
export const pdfPreview = style([viewer]);
globalStyle(`${pdfPreview} ${PdfViewerHeader} > button:last-child`, { display: 'none' });
globalStyle(`${pdfPreview} ${PdfViewerFallbackCard} button + button`, { display: 'none' });

export const content = style([viewer, { display: 'flex', flexDirection: 'column' }]);
