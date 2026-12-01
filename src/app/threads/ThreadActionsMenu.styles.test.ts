import type { StyleRule } from '@vanilla-extract/css';
import { config } from 'folds';
import { expect, it, vi } from 'vitest';
import { menuItemRadius, menuRadius, menuSurface } from '../ui/glass/Surface.css';
import {
  ThreadMenu,
  ThreadMenuDetails,
  ThreadMenuRows,
  ThreadMenuTags,
} from './ThreadActionsMenu.css';
import { FilterDropdown } from './overview/RoomThreadOverview.css';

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

it('shares concentric rem corners across menus and toolbar popovers', () => {
  expect(menuRadius).toBe('0.875rem');
  expect(menuItemRadius).toBe('0.625rem');
  expect(parseFloat(menuRadius) - parseFloat(menuItemRadius)).toBe(0.25); // S100, 4px
  expect(rules.get(menuSurface)).toMatchObject({
    selectors: {
      '&&': { borderRadius: menuRadius, vars: { [config.radii.R300]: menuItemRadius } },
    },
  });
  expect(rules.get(FilterDropdown)).toEqual([
    menuSurface,
    expect.objectContaining({ padding: config.space.S100 }),
  ]);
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
