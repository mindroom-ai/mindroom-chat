import { createVar, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { inDarkTheme } from '../../preferences/themeNames';
import { glassFlat, glassFloating, glassSurface } from '../../ui/styles/Glass.css';
import { touchTarget } from '../../ui/styles/touchTarget';
import { Segment, Segments } from '../../ui/styles/Segmented.css';
import { NavSearchField } from '../../ui/SearchField.css';
import { transition } from '../../ui/styles/transition';
import { ListHeaderActionIdle, listInset } from '../ListNavigation.css';

// At default zoom these controls are 9px apart, so each can use 4px of the gap.
const headerBlockReach = toRem(4);
export const HomeOptionsAction = style([
  // The extra start-side reach keeps the 18px face at least 24px tall at 50% zoom.
  touchTarget('22px', '', { blockReach: headerBlockReach, blockStartReach: toRem(8) }),
  ListHeaderActionIdle,
]);
export const AllThreadsLink = style(touchTarget('22px', '', { blockReach: headerBlockReach }));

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
    paddingInline: listInset,
  },
]);

globalStyle(`${TopNavCategory} > ${NavSearchField}`, {
  borderRadius: toRem(8),
  marginBlockEnd: config.space.S100,
});

const tabOffset = createVar();
const tabUnit = createVar();
export const HomeTabs = style([
  Segments,
  {
    position: 'relative',
    isolation: 'isolate',
    padding: toRem(3),
    columnGap: 0,
    marginBlock: config.space.S100,
    borderRadius: toRem(9),
    backgroundColor: color.Background.ContainerHover,
    vars: { [tabOffset]: '0', [tabUnit]: '100%' },
    selectors: {
      [inDarkTheme('&')]: {
        backgroundColor: `color-mix(in srgb, ${color.SurfaceVariant.Container} 60%, ${color.Background.ContainerHover})`,
      },
      '&[data-active-tab=dms]': { vars: { [tabOffset]: '1' } },
      '&[data-active-tab=agents]': { vars: { [tabOffset]: '2' } },
      '&:dir(rtl)': { vars: { [tabUnit]: '-100%' } },
      '&::before': {
        content: '""',
        position: 'absolute',
        zIndex: -1,
        pointerEvents: 'none',
        insetInlineStart: toRem(3),
        insetBlock: toRem(3),
        inlineSize: `calc((100% - ${toRem(6)}) / 3)`,
        transform: `translateX(calc(${tabOffset} * ${tabUnit}))`,
        borderRadius: toRem(6),
        backgroundColor: color.Surface.Container,
        boxShadow: `0 1px 3px ${color.Other.Shadow}`,
      },
    },
    '@media': {
      '(prefers-reduced-motion: no-preference)': {
        selectors: { '&::before': { transition: transition(['transform']) } },
      },
      '(forced-colors: active)': {
        selectors: { '&::before': { outline: '1px solid Highlight' } },
      },
    },
  },
]);

export const HomeTab = style([
  Segment,
  touchTarget(toRem(1), '', { blockReach: toRem(5) }),
  {
    flex: '1 1 0',
    minInlineSize: 0,
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'center',
    gap: config.space.S100,
    paddingInline: toRem(3),
    selectors: {
      '&[aria-selected=true]': {
        color: `color-mix(in srgb, ${color.Primary.Main} 80%, ${color.Surface.OnContainer})`,
        fontWeight: 600,
      },
    },
  },
]);

export const ListPanel = style({
  isolation: 'isolate',
  display: 'flex',
  flexDirection: 'column',
  flex: '1 1 auto',
  minBlockSize: 0,
});
