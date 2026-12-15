import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it } from 'vitest';
import { RoomThreadOverview } from './RoomThreadOverview';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { SearchButtonFiltering } from './RoomThreadOverview.css';

const noop = () => undefined;

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('the thread filter bar search', () => {
  it.each([
    ['launch', 'launch', true],
    ['is:scheduled', 'is:scheduled', true],
    ['-is:idle', '-is:idle', true],
    ['is:unread OR is:resolved', 'is:resolved OR is:unread', true],
    ['launch is:bogus', 'launch is:bogus', true],
    ['is:bogus', null, true],
    ['is:unread', null, false],
    ['is:unread OR is:unread', null, false],
    ['tag:todo', null, false],
    ['', null, false],
    ['-is:resolved -is:snoozed', null, false],
  ] as const)('sets Search visibility and highlight for %j', (query, visibleValue, highlighted) => {
    const state = applyThreadSearchQuery(
      { ...createDefaultThreadFilterState(), scope: { include: ['room:!sample:example.org'] } },
      query,
      true,
      { crossRoom: true }
    );
    act(() => {
      renderer = create(
        <RoomThreadOverview
          hasMindroomAgents
          crossRoomDsl
          view="space"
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
