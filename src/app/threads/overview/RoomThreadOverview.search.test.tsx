import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { RoomThreadOverview } from './RoomThreadOverview';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
  projectThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { stripCrossRoomFilters } from '../../event-store/threads/savedThreadViews';
import { SearchButtonFiltering } from './RoomThreadOverview.css';

const noop = () => undefined;

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('the thread filter bar search', () => {
  it.each([
    ['space', 'launch', 'launch', true],
    ['space', 'is:scheduled', 'is:scheduled', true],
    ['space', '-is:idle', '-is:idle', true],
    ['space', 'is:unread OR is:resolved', 'is:resolved OR is:unread', true],
    ['compact', 'is:unread OR is:resolved', null, false],
    ['compact', 'is:unread OR is:resolved launch', 'launch', true],
    ['space', 'launch is:bogus', 'launch is:bogus', true],
    ['space', 'is:bogus', null, true],
    ['space', 'is:unread', null, false],
    ['space', 'is:unread OR is:unread', null, false],
    ['space', 'tag:todo', null, false],
    ['space', '', null, false],
    ['space', '-is:resolved -is:snoozed', null, false],
  ] as const)('shows Search in %s for %j', (view, query, visibleValue, highlighted) => {
    const saved = applyThreadSearchQuery(
      { ...createDefaultThreadFilterState(), scope: { include: ['room:!sample:example.org'] } },
      query,
      true,
      { crossRoom: true }
    );
    const crossRoomDsl = view === 'space';
    const state = crossRoomDsl
      ? saved
      : projectThreadFilterState(stripCrossRoomFilters(saved, false), false, {
          normalizeStatusMode: true,
        });
    if (!crossRoomDsl) {
      expect(state).toMatchObject({ statusMode: 'or', unread: 'include', resolved: 'include' });
    }
    act(() => {
      renderer = create(
        <RoomThreadOverview
          hasMindroomAgents={crossRoomDsl}
          crossRoomDsl={crossRoomDsl}
          view={view}
          threadCount={1}
          totalThreadCount={4}
          state={state}
          availableTags={[]}
          onSortDirectionChange={noop}
          onToggleThreadSortFreeze={noop}
          onReset={noop}
          onAddTag={noop}
          onRemoveTag={noop}
          onSearchQueryChange={noop}
        />
      );
    });
    const find = (name: string) =>
      renderer?.root.findAll((node) => typeof node.type === 'string' && name in node.props) ?? [];
    const one = (name: string) => {
      const [node] = find(name);
      if (!node) throw new Error(`no ${name}`);
      return node;
    };
    const toggle = one('data-search-toggle');
    expect(toggle.props['aria-expanded']).toBe(visibleValue !== null);
    if (highlighted) expect(toggle.props.className).toContain(SearchButtonFiltering);
    else expect(toggle.props.className).not.toContain(SearchButtonFiltering);
    expect(find('data-search-input').map((node) => node.props.value)).toEqual(
      visibleValue === null ? [] : [visibleValue]
    );
  });
});
