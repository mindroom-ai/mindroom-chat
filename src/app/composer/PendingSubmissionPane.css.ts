import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { corner } from '../ui/styles/corners';
import { SheetFooter } from '../ui/DialogChrome.css';
import { Viewport } from '../ui/InsetScrollbar.css';
import { glassFloating, glassSurface } from '../ui/styles/Glass.css';
import { boardHeaderHeight, UploadBoardContainer } from './upload/UploadBoard.css';

const divider = `${config.borderWidth.B300} solid color-mix(in srgb, ${color.Surface.ContainerLine} 60%, transparent)`;

export const Pane = style({
  display: 'flex',
  flexDirection: 'column',
  minBlockSize: 0,
  color: color.Surface.OnContainer,
});
export const FullPane = style({ flex: '1 1 auto' });
export const DockedPane = style({ maxBlockSize: '55dvh' });
export const FullPaneStage = style({
  flex: '1 1 auto',
  minBlockSize: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  padding: config.space.S400,
  paddingBlockEnd: `max(${config.space.S400}, env(safe-area-inset-bottom, 0px))`,
});
export const FullPaneCard = style([
  glassSurface({ level: 'overlay', variant: 'Surface' }),
  glassFloating,
  {
    display: 'flex',
    flexDirection: 'column',
    inlineSize: '100%',
    maxInlineSize: toRem(520),
    maxBlockSize: '100%',
    overflow: 'hidden',
    borderRadius: corner.composer,
  },
]);
export const RowPane = style({
  selectors: {
    // Override the shared upload surface's maxHeight independently of CSS load order.
    '&&': { maxBlockSize: '30dvh' },
  },
});
export const TextRowPane = style({ flexShrink: 0 });
export const FileRowPane = style({
  selectors: {
    // Keep room for one file and its progress below the header when the stack scrolls.
    [`${UploadBoardContainer} > &&`]: { minBlockSize: `calc(${boardHeaderHeight} + 5rem)` },
  },
});
export const ScrollableBody = style([
  Viewport,
  {
    flex: '0 1 auto',
    minBlockSize: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S200,
    padding: config.space.S400,
    selectors: { [`${UploadBoardContainer} &`]: { overscrollBehaviorY: 'auto' } },
  },
]);
globalStyle(`${ScrollableBody} > *`, { flexShrink: 0 });
export const RowStatus = style({ paddingInline: config.space.S300 });
export const Row = style({ paddingBlock: config.space.S200, paddingInline: config.space.S300 });

export const CaptionPreview = style({
  backgroundColor: `color-mix(in srgb, ${color.Background.Container} 65%, transparent)`,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  borderRadius: corner.row,
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
});
export const CaptionText = style({
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: 4,
  overflow: 'hidden',
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
  selectors: { [`${Row} &`]: { WebkitLineClamp: 2 } },
});
export const PaneHeader = style({
  flexShrink: 0,
  gap: config.space.S200,
  paddingInline: config.space.S300,
  borderBlockEnd: divider,
});
export const PaneStatus = style({
  flexShrink: 0,
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
  borderBlockEnd: divider,
});
export const PaneFooter = style([SheetFooter, { display: 'flex', justifyContent: 'flex-end' }]);
export const Cancel = style({ flexShrink: 0, whiteSpace: 'nowrap' });
