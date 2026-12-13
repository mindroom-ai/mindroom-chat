// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createDefaultRoomThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { RoomThreadOverview, type RoomThreadOverviewProps } from './RoomThreadOverview';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(cleanup);
const props: RoomThreadOverviewProps = {
  view: 'compact',
  hasMindroomAgents: true,
  threadCount: 3,
  totalThreadCount: 3,
  state: createDefaultRoomThreadFilterState('compact'),
  availableTags: [],
  onSortDirectionChange: vi.fn(),
  onToggleThreadSortFreeze: vi.fn(),
  onReset: vi.fn(),
  onAddTag: vi.fn(),
  onRemoveTag: vi.fn(),
  onSearchQueryChange: vi.fn(),
};

it('hides only sort and freeze while grouped, and keeps the rest of the toolbar', () => {
  const onSelectLayout = vi.fn();
  const onToggleForMe = vi.fn();
  const { container, rerender } = render(
    <RoomThreadOverview {...props} onToggleForMe={onToggleForMe} onSelectLayout={onSelectLayout} />
  );
  expect(container.querySelector('[data-sort-by]')).not.toBeNull();
  expect(container.querySelector('[data-thread-sort-freeze]')).not.toBeNull();
  expect(container.querySelector('[data-active-filter-chips]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Columns' })).toBeNull();
  const freeze = screen.getByRole('button', { name: /lock sort order/i });
  fireEvent.pointerOver(freeze, { pointerType: 'mouse' });
  expect(freeze.hasAttribute('data-icon-gesture')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Group' }));
  expect(onSelectLayout).toHaveBeenCalledWith('group');
  rerender(
    <RoomThreadOverview
      {...props}
      layout="group"
      onSelectLayout={onSelectLayout}
      onToggleForMe={onToggleForMe}
      showColumns
    />
  );
  expect(container.querySelector('[data-sort-by]')).toBeNull();
  expect(container.querySelector('[data-thread-sort-freeze]')).toBeNull();
  expect(screen.getByRole('button', { name: 'Group', pressed: true })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Columns', pressed: false })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Filters' })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Time' })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Search threads' })).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: 'For me', pressed: false }));
  expect(onToggleForMe).toHaveBeenCalledOnce();
  rerender(<RoomThreadOverview {...props} onSelectLayout={onSelectLayout} />);
  expect(
    screen.getByRole('button', { name: /lock sort order/i }).hasAttribute('data-icon-gesture')
  ).toBe(false);
});

it('opens statistics from the count and returns focus on Escape', () => {
  const { container, rerender } = render(
    <RoomThreadOverview {...props} totalThreadCount={4} ignoredCount={2} />
  );
  const count = screen.getByRole('button', { name: 'Thread statistics: 3 threads' });
  expect(count).toBe(container.querySelector('[data-thread-count][data-info-button]'));
  expect(within(count).getByText('3').getAttribute('data-reserve')).toBe('4');
  const bubbles = count.querySelectorAll('svg[data-icon-motion="messages"] > g > path');
  expect(bubbles).toHaveLength(2);
  for (const bubble of bubbles) expect(bubble.getAttribute('d')).toMatch(/[zZ]$/);
  fireEvent.pointerOver(count, { pointerType: 'mouse' });
  expect(count.hasAttribute('data-icon-gesture')).toBe(true);
  fireEvent.animationEnd(bubbles[0]!);
  expect(count.hasAttribute('data-icon-gesture')).toBe(false);
  fireEvent.click(count);
  expect(count.hasAttribute('data-icon-gesture')).toBe(true);
  fireEvent.animationEnd(bubbles[1]!);
  const stats = screen.getByRole('dialog');
  expect(stats.hasAttribute('data-owns-focus')).toBe(true);
  expect(document.activeElement).toBe(stats);
  expect(within(stats).getByText('Ignored').parentElement?.textContent).toBe('Ignored2');
  rerender(<RoomThreadOverview {...props} ignoredCount={0} />);
  expect(within(stats).queryByText('Ignored')).toBeNull();
  fireEvent.keyDown(stats, { key: 'Escape' });
  expect(document.activeElement).toBe(count);
  expect(count.hasAttribute('data-icon-gesture')).toBe(false);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('offers cleanup before search only when there are eligible threads', () => {
  const onOpen = vi.fn();
  const { rerender } = render(<RoomThreadOverview {...props} />);
  expect(screen.queryByRole('button', { name: /Clean up/ })).toBeNull();
  rerender(<RoomThreadOverview {...props} staleCleanup={{ count: 0, days: 30, onOpen }} />);
  expect(screen.queryByRole('button', { name: /Clean up/ })).toBeNull();
  rerender(<RoomThreadOverview {...props} staleCleanup={{ count: 4, days: 30, onOpen }} />);
  const button = screen.getByRole('button', { name: 'Clean up · 4' });
  expect(button.dataset.staleCleanupTrigger).toBe('toolbar');
  expect(
    button.compareDocumentPosition(screen.getByRole('button', { name: 'Search threads' }))
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  fireEvent.click(button);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(button);
  expect(button.hasAttribute('data-icon-gesture')).toBe(true);
  rerender(<RoomThreadOverview {...props} staleCleanup={{ count: 1_234, days: 30, onOpen }} />);
  expect(screen.getByRole('button', { name: 'Clean up · 1,234' })).toBe(button);
  expect(within(button).getByText('1,234')).toBeDefined();
  expect(button.hasAttribute('data-icon-gesture')).toBe(true);
  rerender(<RoomThreadOverview {...props} />);
  expect(button.isConnected).toBe(false);
  rerender(<RoomThreadOverview {...props} staleCleanup={{ count: 4, days: 30, onOpen }} />);
  expect(
    screen.getByRole('button', { name: 'Clean up · 4' }).hasAttribute('data-icon-gesture')
  ).toBe(false);
});

it('opens room-wide cleanup from statistics using the count button as the return focus target', () => {
  const onOpen = vi.fn();
  const { rerender } = render(
    <RoomThreadOverview {...props} staleCleanup={{ count: 0, days: 30, onOpen }} />
  );
  const count = screen.getByRole('button', { name: 'Thread statistics: 3 threads' });
  fireEvent.click(count);
  const stats = screen.getByRole('dialog');
  expect(within(stats).queryByRole('button', { name: /Clean up/ })).toBeNull();
  rerender(<RoomThreadOverview {...props} staleCleanup={{ count: 4, days: 30, onOpen }} />);
  const action = within(stats).getByRole('button', { name: 'Clean up 4' });
  expect(action.dataset.staleCleanupTrigger).toBe('info-popover');
  expect(fireEvent.mouseDown(action)).toBe(false); // Safari must not blur the panel before click.
  expect(document.activeElement).toBe(stats);
  fireEvent.click(action);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(count);
  expect(document.activeElement).toBe(count);
});

it('keeps Agents only in the facet popover when the room hides the robot', () => {
  const state = { ...props.state, agent: 'include' } as const;
  const onUpdateFilters = vi.fn();
  const { rerender } = render(<RoomThreadOverview {...props} hasMindroomAgents={false} />);
  expect(screen.queryByRole('button', { name: 'Agents only' })).toBeNull();
  rerender(
    <RoomThreadOverview
      {...props}
      state={state}
      showAgentsOnlyToggle={false}
      onUpdateFilters={onUpdateFilters}
    />
  );
  expect(screen.queryByRole('button', { name: 'Agents only' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Filters 1' }));
  expect(screen.getByRole('button', { name: 'Remove filter: Agents only' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Clear facet filters' }));
  expect(onUpdateFilters.mock.calls[0]?.[0](state).agent).toBeUndefined();
});

it('keeps the robot, saved presets, chips, and split Clear in sync', () => {
  function Toolbar() {
    const [state, setState] = useState(props.state);
    return (
      <RoomThreadOverview
        {...props}
        state={state}
        onToggleForMe={() => setState((prev) => ({ ...prev, forMe: !prev.forMe }))}
        onUpdateFilters={setState}
        savedViewsControls={{ onApplyView: setState, getCurrentViewState: () => state }}
      />
    );
  }
  render(<Toolbar />);
  const robot = screen.getByRole('button', { name: 'Agents only', pressed: false });
  expect(robot.previousElementSibling).toBe(screen.getByRole('button', { name: 'For me' }));
  fireEvent.click(robot);
  expect(robot.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(robot);
  expect(robot.getAttribute('aria-pressed')).toBe('false');
  const clear = () => screen.getByRole('button', { name: 'Clear facet filters' });
  const openSaved = (label = 'Filters') => {
    fireEvent.click(screen.getByRole('button', { name: label }));
    fireEvent.click(screen.getByRole('tab', { name: 'Saved' }));
    return within(screen.getByRole('tabpanel'));
  };
  fireEvent.click(openSaved().getByRole('button', { name: 'Agents only', pressed: false }));
  expect(robot.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('button', { name: 'Clear facet filters' })).toBeNull();
  expect(openSaved().getByRole('button', { name: 'Agents only', pressed: true })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Remove filter: Agents only' })).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: 'Visibility' }));
  fireEvent.click(screen.getByRole('button', { name: 'Unread' }));
  expect(screen.getByRole('button', { name: 'Filters 1' })).toBeTruthy();
  fireEvent.click(clear());
  expect(robot.getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(robot);
  expect(robot.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(openSaved().getByRole('button', { name: 'Humans only' }));
  openSaved('Filters 1');
  expect(screen.getByRole('button', { name: 'Remove filter: Humans only' })).toBeTruthy();
  fireEvent.click(clear());
  expect(openSaved().getByRole('button', { name: 'Humans only', pressed: false })).toBeTruthy();
});

it.each(['keyboard', 'mouse'])('retires the split Clear glyph after %s activation', (input) => {
  function Toolbar() {
    const [state, setState] = useState<ThreadFilterState>({ ...props.state, unread: 'include' });
    return <RoomThreadOverview {...props} state={state} onUpdateFilters={setState} />;
  }
  render(<Toolbar />);
  fireEvent.click(screen.getByRole('button', { name: 'Filters 1' }));
  const clear = screen.getByRole('button', { name: 'Clear facet filters' });
  const glyph = clear.querySelector('svg')!;
  if (input === 'mouse') {
    fireEvent.pointerOver(clear, { pointerType: 'mouse' });
    expect(clear.getAttribute('data-icon-gesture')).toBe('');
  } else {
    clear.focus();
    expect(clear.hasAttribute('data-icon-gesture')).toBe(false);
  }
  fireEvent.click(clear, { detail: input === 'keyboard' ? 0 : 1 });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Clear facet filters' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Filters' }));
  expect(glyph.isConnected).toBe(true);
  expect(clear.hasAttribute('inert')).toBe(true);
  expect(clear.getAttribute('data-icon-gesture')).toBe('');
  fireEvent.animationEnd(glyph);
  expect(glyph.isConnected).toBe(false);
});

it('keeps each sort and lock path mounted when a click changes the icon mid-gesture', () => {
  function Toolbar() {
    const [ascending, setAscending] = useState(false);
    const [frozen, setFrozen] = useState(false);
    return (
      <RoomThreadOverview
        {...props}
        state={{ ...props.state, sortBy: 'lastReply', sortDirection: ascending ? 'asc' : 'desc' }}
        isThreadSortFrozen={frozen}
        onSortDirectionChange={() => setAscending(!ascending)}
        onToggleThreadSortFreeze={() => setFrozen(!frozen)}
      />
    );
  }
  render(<Toolbar />);
  for (const [name, part] of [
    ['Last Reply', 4],
    [/lock sort order/i, 3],
  ] as const) {
    const button = screen.getByRole('button', { name });
    const selector = `svg > path:nth-child(${part})`;
    const path = button.querySelector(selector)!;
    const before = path.getAttribute('d');
    fireEvent.pointerOver(button, { pointerType: 'mouse' });
    fireEvent.click(button);
    expect(button.querySelector(selector)).toBe(path);
    if (name === 'Last Reply') {
      expect(button.getAttribute('data-sort-direction')).toBe('asc');
      expect(path.getAttribute('d')).toBe(before);
    }
    expect(button.hasAttribute('data-icon-gesture')).toBe(true);
    fireEvent.animationEnd(path);
    expect(button.hasAttribute('data-icon-gesture')).toBe(false);
    expect(path.getAttribute('d')).not.toBe(before);
  }
});
