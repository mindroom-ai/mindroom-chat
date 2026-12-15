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
    ['launch', true],
    ['is:scheduled', true],
    ['-is:idle', true],
    ['tag:todo', false],
    ['-is:resolved -is:snoozed', false],
  ] as const)('shows Search for %j only if it has search-only filters', (query, filtering) => {
    act(() => {
      renderer = create(
        <RoomThreadOverview
          hasMindroomAgents
          threadCount={1}
          totalThreadCount={4}
          state={applyThreadSearchQuery(createDefaultThreadFilterState(), query, true)}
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
    expect(toggle.props['aria-expanded']).toBe(filtering);
    if (filtering) expect(toggle.props.className).toContain(SearchButtonFiltering);
    else expect(toggle.props.className).not.toContain(SearchButtonFiltering);
    expect(find('data-search-input').map((node) => node.props.value)).toEqual(
      filtering ? [query] : []
    );
  });
});
