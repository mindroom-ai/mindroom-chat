// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import {
  addTagFilter,
  createDefaultRoomThreadFilterState,
  serializeThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { UnifiedFiltersPopover } from './UnifiedFiltersPopover';
import type { ThreadFilterView } from './threadFilterFacets';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(cleanup);

const TestFilters = ({
  initial,
  view = 'compact',
  grouped = false,
  rooms = false,
}: {
  initial?: ThreadFilterState;
  view?: ThreadFilterView;
  grouped?: boolean;
  rooms?: boolean;
}) => {
  const [state, setState] = useState(initial ?? createDefaultRoomThreadFilterState(view));
  return (
    <>
      <UnifiedFiltersPopover
        state={state}
        view={view}
        grouped={grouped}
        onUpdate={setState}
        roomsFacet={
          rooms
            ? { panel: <span>Room options</span>, labels: new Map(), onRemove: vi.fn() }
            : undefined
        }
        tagsFacet={{
          tags: ['sample'],
          selected: state.tags,
          onAdd: (tag) => setState(addTagFilter(state, tag)),
          onRemove: vi.fn(),
          onClear: vi.fn(),
        }}
      />
      <output data-testid="state">{JSON.stringify(serializeThreadFilterState(state))}</output>
    </>
  );
};

it('counts only owned facets, switches them with the keyboard, and clears them without resetting Time or For me', () => {
  render(
    <TestFilters
      rooms
      initial={{
        ...createDefaultRoomThreadFilterState('compact'),
        rooms: ['!sample:example.org'],
        forMe: true,
        time: { kind: 'within', days: 7 },
      }}
    />
  );
  const button = screen.getByRole('button', { name: 'Filters (1)' });
  fireEvent.click(button);
  const panel = screen.getByRole('dialog');
  expect(panel.hasAttribute('data-owns-focus')).toBe(true);
  const rooms = within(panel).getByRole('tab', { name: 'Rooms (1)', selected: true });
  expect(document.activeElement).toBe(rooms);
  expect(within(panel).getByRole('tabpanel').textContent).toBe('Room options');
  fireEvent.keyDown(rooms, { key: 'ArrowRight' });
  const tags = within(panel).getByRole('tab', { name: 'Tags', selected: true });
  expect(document.activeElement).toBe(tags);
  expect(within(panel).queryAllByRole('dialog')).toHaveLength(0);
  fireEvent.click(within(panel).getByRole('checkbox', { name: 'sample' }));
  expect(button.getAttribute('aria-label')).toBe('Filters (2)');
  fireEvent.click(within(panel).getByRole('button', { name: 'Clear facet filters' }));
  expect(button.getAttribute('aria-label')).toBe('Filters');
  expect(screen.getByTestId('state').textContent).toContain('"forMe":true');
  expect(screen.getByTestId('state').textContent).toContain('"time":{"kind":"within","days":7}');
  fireEvent.keyDown(tags, { key: 'Escape' });
  expect(document.activeElement).toBe(button);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('does not badge a DSL status that Visibility cannot represent', () => {
  render(
    <TestFilters
      initial={{ ...createDefaultRoomThreadFilterState('compact'), unread: 'exclude' }}
    />
  );
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  expect(screen.queryByRole('button', { name: 'Clear facet filters' })).toBeNull();
});

it.each<[ThreadFilterView, boolean, string[]]>([
  ['compact', false, ['Include Done', 'Include Snoozed', 'Unread only']],
  ['compact', true, ['Unread only']],
  ['threads', false, ['Hide Done', 'Unread only']],
  ['space', true, ['Hide Done', 'Unread only']],
])('shows the right visibility controls for %s (grouped=%s)', (view, grouped, names) => {
  render(<TestFilters view={view} grouped={grouped} />);
  const button = screen.getByRole('button', { name: 'Filters' });
  fireEvent.click(button);
  expect(screen.queryByRole('tab', { name: 'Rooms' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Visibility' }));
  const panel = screen.getByRole('tabpanel');
  const toggles = within(panel).getAllByRole<HTMLInputElement>('checkbox');
  expect(toggles).toEqual(
    names.map((name) => within(panel).getByRole('checkbox', { name, checked: false }))
  );
  fireEvent.click(toggles[0]!);
  expect(button.getAttribute('aria-label')).toBe('Filters (1)');
  expect(screen.getByRole('tab', { name: 'Visibility (1)' })).toBeDefined();
});
