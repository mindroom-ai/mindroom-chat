// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it } from 'vitest';
import {
  applyThreadSearchQuery,
  createDefaultThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  pendingSavedThreadViewsAtom,
  savedThreadViewsAccountAtom,
  saveSavedThreadView,
} from '../../event-store/threads/savedThreadViews';
import { RoomThreadOverview } from './RoomThreadOverview';
import { useSavedViewsFacet } from './SavedViewsPanel';

const noop = () => undefined;
const overviewProps = {
  crossRoomDsl: true,
  hasMindroomAgents: false,
  threadCount: 1,
  totalThreadCount: 3,
  availableTags: [],
  onSortDirectionChange: noop,
  onToggleThreadSortFreeze: noop,
  onReset: noop,
  onAddTag: noop,
  onRemoveTag: noop,
};
afterEach(cleanup);

it('offers cross-room search and a single Time filter without agents', () => {
  const initialQuery = 'in:"sample space"';
  function Overview() {
    const [state, setState] = useState(() =>
      applyThreadSearchQuery(createDefaultThreadFilterState(), initialQuery, false, {
        crossRoom: true,
      })
    );
    return (
      <RoomThreadOverview
        {...overviewProps}
        state={state}
        onSearchQueryChange={(query) =>
          setState((prev) => applyThreadSearchQuery(prev, query, false, { crossRoom: true }))
        }
      />
    );
  }
  render(<Overview />);

  const toolbar = within(screen.getByRole('toolbar', { name: 'Thread filters' }));
  expect(toolbar.getAllByRole('button', { name: 'Time' })).toHaveLength(1);
  expect(toolbar.queryByRole('button', { name: 'Activity recency' })).toBeNull();
  fireEvent.click(toolbar.getByRole('button', { name: 'Search threads' }));

  const input = toolbar.getByRole<HTMLInputElement>('textbox', { name: 'Search threads' });
  expect(input.placeholder).toBe('Search: in:… from:…');
  expect(input.value).toBe(initialQuery);

  // The committed query normalizes whitespace, but the input must not overwrite the draft.
  const draft = 'from:"sample person" ';
  fireEvent.change(input, { target: { value: draft } });
  expect(input.value).toBe(draft);
});

it('matches existing and newly saved searches before the search commits', () => {
  const defaults = createDefaultThreadFilterState();
  const state = { ...defaults, freeText: 'Garden Club' };
  const store = createStore();
  const userId = '@tester:example.org';
  store.set(savedThreadViewsAccountAtom, { userId, views: {}, legacyViews: {} });
  store.set(pendingSavedThreadViewsAtom, { userId, deviceId: 'GARDEN', edits: {} });
  saveSavedThreadView(store, 'Garden Club', state);
  saveSavedThreadView(store, 'Design System', { ...defaults, freeText: 'Design System' });
  let draft = state;

  function Overview() {
    const savedViewsFacet = useSavedViewsFacet({
      state,
      defaults,
      grouped: false,
      crossRoomDsl: true,
      hasMindroomAgents: false,
      getCurrentViewState: () => draft,
      onApplyView: noop,
    });
    return (
      <RoomThreadOverview
        {...overviewProps}
        view="space"
        state={state}
        savedViewsFacet={savedViewsFacet}
        onSearchQueryChange={(query) => {
          draft = applyThreadSearchQuery(state, query, false, { crossRoom: true });
        }}
      />
    );
  }
  render(
    <Provider store={store}>
      <Overview />
    </Provider>
  );

  const chips = () => within(screen.getByRole('group', { name: 'Active thread filters' }));
  expect(chips().getByRole('button', { name: 'Garden Club' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Search threads' }));
  const input = screen.getByRole('textbox', { name: 'Search threads' });
  const type = (value: string) => fireEvent.change(input, { target: { value } });

  type('Design System');
  expect(chips().getByRole('button', { name: 'Design System' })).toBeTruthy();
  expect(chips().queryByRole('button', { name: 'Garden Club' })).toBeNull();

  type('Weekly Triage');
  expect(chips().queryByRole('button', { name: 'Design System' })).toBeNull();
  fireEvent.click(chips().getByRole('button', { name: 'Save filter' }));
  const name = screen.getByRole('textbox', { name: 'View name' });
  fireEvent.change(name, { target: { value: 'Weekly Triage' } });
  fireEvent.submit(name.closest('form')!);
  expect(chips().getByRole('button', { name: 'Weekly Triage' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Weekly Triage', pressed: true })).toBeTruthy();

  // Reverting to the canonical query must replace the match from the previous draft.
  type('Garden Club');
  expect(chips().getByRole('button', { name: 'Garden Club' })).toBeTruthy();
  expect(chips().queryByRole('button', { name: 'Weekly Triage' })).toBeNull();
});
