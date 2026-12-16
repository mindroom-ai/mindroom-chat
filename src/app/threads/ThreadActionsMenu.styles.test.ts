import { fallbackVar, type StyleRule } from '@vanilla-extract/css';
import { config } from 'folds';
import { expect, it, vi } from 'vitest';
import {
  floatingCardSurface,
  menuDividerInset,
  menuDividerSurface,
  menuItemRadius,
  menuItemSurface,
  menuRadius,
  menuSurface,
  overlaySurface,
} from '../ui/glass/Surface.css';
import { corner } from '../ui/styles/corners';
import {
  ThreadMenu,
  ThreadMenuDetails,
  ThreadMenuRows,
  ThreadMenuTags,
} from './ThreadActionsMenu.css';
import { FilterDropdown } from './overview/RoomThreadOverview.css';
import { Option } from './overview/ThreadFilterDropdown.css';
import { Preset } from './overview/ThreadTimeFilter.css';

vi.unmock('../ui/glass/Surface.css');

type Rule = StyleRule | (StyleRule | string)[];
const rules = vi.hoisted(() => new Map<string, Rule>());
// Capture declarations supplied to the CSS compiler, including their media scope.
vi.mock('@vanilla-extract/css', async (original) => ({
  ...(await original<typeof import('@vanilla-extract/css')>()),
  style: (rule: Rule) => {
    const name = `style-${rules.size}`;
    rules.set(name, rule);
    return name;
  },
}));

it('gives floating surfaces only an overridable radius, without clipping or menu vars', () => {
  expect(rules.get(overlaySurface)).toStrictEqual({
    selectors: { ':where(&)': { borderRadius: corner.dialog } },
  });
});

it('shares concentric rem corners and divider insets across menus and toolbar popovers', () => {
  expect(menuRadius).toBe('0.875rem');
  expect(menuItemRadius).toBe('0.625rem');
  expect(parseFloat(menuRadius) - parseFloat(menuItemRadius)).toBe(0.25); // S100, 4px
  expect(menuDividerInset).toBe(config.space.S300);
  const rule = rules.get(menuSurface) as StyleRule;
  const surface = rule.selectors?.['&&'];
  expect(surface?.borderRadius).toBe(menuRadius);
  const vars = Object.entries(surface?.vars ?? {});
  expect(vars).toHaveLength(2);
  const [rowRadius] = vars.find(([, value]) => value === menuItemRadius)!;
  const [dividerMargin] = vars.find(([, value]) => value === menuDividerInset)!;
  expect(rowRadius).not.toBe(config.radii.R300);
  expect(dividerMargin).not.toBe(config.space.S0);
  expect(rules.get(menuItemSurface)).toMatchObject({
    selectors: {
      '&&': { borderRadius: fallbackVar(rowRadius, corner.control) },
    },
  });
  expect(rules.get(menuDividerSurface)).toMatchObject({
    selectors: {
      '&&': { marginInline: fallbackVar(dividerMargin, config.space.S0) },
    },
  });
  expect(rules.get(floatingCardSurface)).toMatchObject({
    selectors: {
      '&&&': {
        borderRadius: corner.card,
        vars: { [rowRadius]: corner.control, [dividerMargin]: config.space.S0 },
      },
    },
  });
  expect(rules.get(FilterDropdown)).toEqual([
    menuSurface,
    expect.objectContaining({ padding: config.space.S100 }),
  ]);
  expect(rules.get(Option)).toMatchObject({ borderRadius: menuItemRadius });
  expect(rules.get(Preset)).toContainEqual(
    expect.objectContaining({
      selectors: expect.objectContaining({ '&&': { borderRadius: menuItemRadius } }),
    })
  );
  expect(rules.get(ThreadMenuTags)).toMatchObject({
    borderStartStartRadius: menuRadius,
    borderStartEndRadius: menuRadius,
  });
});

it('constrains the menu clear of the safe areas and scrolls its rows on every pointer', () => {
  expect(rules.get(ThreadMenu)).toMatchObject({
    display: 'flex',
    flexDirection: 'column',
    maxHeight:
      'calc(100dvh - 4.5rem - var(--app-inset-top, env(safe-area-inset-top, 0px)) - env(safe-area-inset-bottom, 0px))',
  });
  expect(rules.get(ThreadMenuRows)).toMatchObject({
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  });
});

it('hides the details and their divider while no detail has content, as the hover card does', () => {
  expect(rules.get(ThreadMenuDetails)).toEqual({
    selectors: {
      '&:not(:has([data-thread-detail]:not(:empty)))': { display: 'none' },
    },
  });
});
