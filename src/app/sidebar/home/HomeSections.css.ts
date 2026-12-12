import { style } from '@vanilla-extract/css';
import { color, config, DefaultReset, toRem } from 'folds';
import { glassFlat, glassFloating, glassSurface } from '../../ui/styles/Glass.css';
import { touchTarget } from '../../ui/styles/touchTarget';
import { Segment, Segments } from '../../ui/styles/Segmented.css';

export const AllThreadsLink = style(touchTarget('22px', '', { blockReach: toRem(4) }));

/** Small green dot on the bottom-end corner of an agent avatar while the agent has an active run. */
export const AgentActiveRunDot = style({
  position: 'absolute',
  insetInlineEnd: toRem(-2),
  insetBlockEnd: toRem(-2),
  inlineSize: toRem(8),
  blockSize: toRem(8),
  borderRadius: config.radii.Pill,
  backgroundColor: color.Success.Main,
  boxShadow: `0 0 0 ${toRem(1.5)} ${color.Background.Container}`,
  pointerEvents: 'none',
  '@media': {
    '(forced-colors: active)': {
      border: '2px solid Highlight',
    },
  },
});

/** Inline error text shown below an agent row if starting its direct chat fails. */
export const AgentStartError = style({
  color: color.Critical.Main,
  paddingInlineStart: toRem(36),
  paddingInlineEnd: config.space.S200,
  paddingBlockStart: config.space.S100,
  margin: 0,
});

/** Search, All threads and list controls stay with the sticky title bar. */
export const TopNavCategory = style([
  glassSurface({ level: 'panel', variant: 'Background' }),
  glassFlat,
  glassFloating,
  {
    display: 'flex',
    flexDirection: 'column',
    gap: config.space.S100,
    paddingInline: config.space.S200,
  },
]);

export const HomeTabs = style([Segments, { marginBlock: config.space.S100 }]);

export const HomeTab = style([
  Segment,
  // Half the gaps between tabs and to the adjacent rows, without growing the sticky chrome.
  touchTarget(toRem(1), '', { blockReach: toRem(5) }),
  {
    flex: '1 1 0',
    minInlineSize: 0,
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    gap: config.space.S100,
    selectors: {
      '&[aria-selected=true]': {
        backgroundColor: color.Surface.Container,
        color: color.Surface.OnContainer,
        fontWeight: 600,
      },
    },
  },
]);

export const PeopleInput = style([
  DefaultReset,
  {
    minInlineSize: 0,
    flexGrow: 1,
    height: '100%',
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    selectors: {
      '&::placeholder': { color: 'inherit', opacity: 0.7 },
      '&:focus-visible': { outline: `${toRem(2)} solid ${color.Primary.Main}`, outlineOffset: 0 },
    },
  },
]);

export const ListPanel = style({
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minBlockSize: 0,
});
