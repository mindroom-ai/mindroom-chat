import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Segments } from '../../ui/styles/Segmented.css';
import { Panel, StripBar } from './TextAttachmentViewer.css';

export const Sheets = style([
  Segments,
  StripBar,
  {
    display: 'flex',
    flexWrap: 'nowrap',
    inlineSize: '100%',
    overflowX: 'auto',
    overscrollBehaviorInline: 'contain',
    borderRadius: 0,
  },
]);
export const Tab = style({
  flexShrink: 0,
  maxInlineSize: 'min(18rem, 100%)',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});
export const SheetPanel = style([
  Panel,
  {
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 0',
    minBlockSize: 0,
    minInlineSize: 0,
    overflow: 'hidden',
  },
]);
export const Title = style({ flex: '1 1 0', minInlineSize: 0 });
export const Message = style({
  flex: '1 1 0',
  padding: config.space.S400,
  fontSize: toRem(13),
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
});
