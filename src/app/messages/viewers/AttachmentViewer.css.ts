import { style } from '@vanilla-extract/css';

export const EmbeddedViewer = style({ flex: '1 1 auto', minHeight: 0 });

export const LoadStatus = style({
  minBlockSize: '6rem',
  blockSize: '100%',
  flexWrap: 'wrap',
  alignContent: 'center',
  padding: '1rem',
});
