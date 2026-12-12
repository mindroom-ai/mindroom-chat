import { globalStyle, style } from '@vanilla-extract/css';
import { color, config } from 'folds';

export const Header = style({ justifyContent: 'space-between' });

export const Body = style({
  display: 'grid',
  overflowWrap: 'anywhere',
  gap: config.space.S400,
  paddingBlock: config.space.S300,
  paddingInline: config.space.S400,
});

export const Stack = style({ display: 'grid', minInlineSize: 0, gap: config.space.S200 });

export const Controls = style({
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
});

export const TabBar = style([
  Controls,
  {
    flexShrink: 0,
    minInlineSize: 0,
    paddingBlock: config.space.S200,
    paddingInline: config.space.S400,
    borderBlockEnd: `${config.borderWidth.B300} solid color-mix(in srgb, ${color.Surface.ContainerLine} 60%, transparent)`,
  },
]);

export const Footer = style([Controls, { justifyContent: 'space-between' }]);

export const Tabs = style({
  flexWrap: 'nowrap',
  overflowX: 'auto',
  minInlineSize: 0,
  maxInlineSize: '100%',
  scrollbarWidth: 'thin',
});

export const Tab = style({
  flexShrink: 0,
  maxInlineSize: '12rem',
  textOverflow: 'ellipsis',
  overflow: 'hidden',
  whiteSpace: 'nowrap',
  selectors: {
    '&&[aria-selected=true]': {
      backgroundColor: color.Surface.Container,
      color: color.Surface.OnContainer,
      fontWeight: 600,
    },
  },
});

export const Editor = style({
  display: 'grid',
  alignItems: 'start',
  gap: config.space.S400,
  '@media': { '(min-width: 50rem)': { gridTemplateColumns: '1fr 1fr' } },
});

export const Note = style({
  padding: config.space.S200,
  color: color.Surface.OnContainer,
  background: color.Background.Container,
  border: `thin solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R400,
  font: 'inherit',
  resize: 'vertical',
});

export const Checklist = style({ maxBlockSize: '18rem' });
export const Choices = style({ maxBlockSize: '11rem' });

export const Row = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  inlineSize: '100%',
  minBlockSize: '2.5rem',
  padding: config.space.S200,
  textAlign: 'start',
  color: color.Surface.OnContainer,
});

export const Turn = style([Row, { alignItems: 'start', cursor: 'pointer' }]);

export const TurnText = style({
  display: 'grid',
  overflowWrap: 'anywhere',
  gap: config.space.S100,
});

export const RoomOption = style([
  Row,
  {
    font: 'inherit',
    border: 'thin solid transparent',
    background: 'transparent',
    cursor: 'pointer',
    selectors: {
      '&[aria-pressed=true]': {
        background: color.Primary.Container,
        color: color.Primary.OnContainer,
        borderColor: color.Primary.ContainerLine,
      },
      '&:focus-visible': {
        outline: `0.125rem solid ${color.Primary.Main}`,
        outlineOffset: '-0.125rem',
      },
      '&:disabled': { opacity: 0.55, cursor: 'not-allowed' },
    },
  },
]);

export const RoomName = style({
  flex: 1,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
});

export const DisambiguatedRoomName = style({ flex: 1, minInlineSize: 0, overflowWrap: 'anywhere' });

export const Badge = style({
  flexShrink: 0,
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
  fontSize: '0.75em',
});

export const Warning = style({ color: color.Warning.Main });

export const Preview = style({
  padding: config.space.S300,
  border: `thin solid ${color.Surface.ContainerLine}`,
  borderRadius: config.radii.R400,
  background: color.Background.Container,
  overflowWrap: 'anywhere',
  unicodeBidi: 'plaintext',
});

globalStyle(`${Preview} > * + *`, { marginBlockStart: config.space.S200 });
globalStyle(`${Preview} h3`, { fontSize: '1.125em', fontWeight: 600 });
