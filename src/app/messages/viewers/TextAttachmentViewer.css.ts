import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { Segment, Segments } from '../../ui/styles/Segmented.css';

const surfaceOf = (tone: typeof color.Surface) => ({
  backgroundColor: tone.Container,
  color: tone.OnContainer,
});

export const Toolbar = style({ flexShrink: 0 });

const stripLayout = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: config.space.S200,
} as const;

export const StripBar = style({
  ...stripLayout,
  ...surfaceOf(color.SurfaceVariant),
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
});

export const ModeBar = style({
  ...stripLayout,
  paddingInline: config.space.S400,
  paddingBlockEnd: config.space.S200,
});

export const Tabs = style([
  Segments,
  {
    flexWrap: 'wrap',
    maxInlineSize: '100%',
    border: `${config.borderWidth.B300} solid ${color.SurfaceVariant.ContainerLine}`,
  },
]);

export const Tab = style([
  Segment,
  {
    minBlockSize: toRem(28),
    selectors: {
      '&[aria-selected="true"]': {
        ...surfaceOf(color.Primary),
        fontWeight: config.fontWeight.W600,
      },
      '&:hover:not(:disabled):not([aria-selected="true"])': {
        backgroundColor: color.SurfaceVariant.ContainerHover,
      },
      '&:disabled': { opacity: 0.55, cursor: 'default' },
    },
  },
]);

export const LargeFileBanner = style({
  ...surfaceOf(color.Warning),
  paddingBlock: config.space.S200,
  paddingInline: config.space.S300,
  borderBlockEnd: `${config.borderWidth.B300} solid ${color.Warning.ContainerLine}`,
});

export const Panel = style({
  selectors: {
    '&:focus-visible': {
      outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
      outlineOffset: `calc(-1 * ${config.borderWidth.B600})`,
    },
  },
});
