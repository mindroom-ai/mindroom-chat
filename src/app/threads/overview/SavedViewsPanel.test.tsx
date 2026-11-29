// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createDefaultThreadFilterState,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import {
  pendingSavedThreadViewsAtom,
  savedThreadViewsAccountAtom,
  saveSavedThreadView,
} from '../../event-store/threads/savedThreadViews';
import { SavedViewsPanel, useSavedViewsFacet } from './SavedViewsPanel';
import { ToolbarPopover } from './ToolbarPopover';

vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn }) };
});
afterEach(cleanup);

const defaults = createDefaultThreadFilterState();
const unread = { ...defaults, unread: 'include' } as const;
const button = (name: string) => screen.getByRole('button', { name });
const field = (name = 'View name') => screen.getByRole<HTMLInputElement>('textbox', { name });
const change = (field: HTMLInputElement, value: string) =>
  fireEvent.change(field, { target: { value } });

function openPanel(
  state: ThreadFilterState,
  entries: [string, ThreadFilterState][] = [],
  getCurrentViewState = () => state,
  crossRoomDsl = false
) {
  const store = createStore();
  const userId = '@garden:example.test';
  store.set(savedThreadViewsAccountAtom, { userId, views: {}, legacyViews: {} });
  store.set(pendingSavedThreadViewsAtom, { userId, deviceId: 'GARDEN', edits: {} });
  for (const [name, filter] of entries) saveSavedThreadView(store, name, filter);
  const onApplyView = vi.fn();
  const TestPanel = () => {
    const facet = useSavedViewsFacet({
      state,
      defaults,
      grouped: false,
      hasMindroomAgents: true,
      crossRoomDsl,
      onApplyView,
      getCurrentViewState,
    });
    return (
      <ToolbarPopover name="filters" label="Filters" trigger="Filters">
        {(onClose) => (
          <SavedViewsPanel
            facet={facet}
            state={state}
            autoFocusSave={facet.canSave}
            onClose={onClose}
          />
        )}
      </ToolbarPopover>
    );
  };
  render(
    <Provider store={store}>
      <TestPanel />
    </Provider>
  );
  fireEvent.click(button('Filters'));
  return onApplyView;
}

it('saves the latest search draft without closing and applies it from the active row', () => {
  let draft: ThreadFilterState = unread;
  const onApply = openPanel(unread, [], () => draft, true);
  expect(document.activeElement).toBe(field());
  fireEvent.click(button('Save'));
  expect(screen.getByRole('alert').textContent).toBe('Enter a view name.');
  draft = { ...unread, freeText: 'Garden Club' };
  change(field(), 'Weekly Triage');
  fireEvent.click(button('Save'));
  expect(field().value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Weekly Triage', pressed: true }));
  expect(onApply).toHaveBeenCalledWith(draft);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('renames inline, keeps Escape inside the editor, and restores focus when deleting', () => {
  openPanel(defaults, [
    ['Garden Club', unread],
    ['Weekly Triage', { ...unread, forMe: true }],
  ]);
  expect(field().disabled).toBe(true);
  fireEvent.click(button('Rename Garden Club'));
  const edit = field('Rename Garden Club');
  expect(document.activeElement).toBe(edit);
  change(edit, 'Design System');
  fireEvent.keyDown(edit, { key: 'Escape' });
  expect(document.activeElement).toBe(button('Rename Garden Club'));
  fireEvent.click(button('Rename Garden Club'));
  const rename = field('Rename Garden Club');
  change(rename, 'Design System');
  fireEvent.submit(rename.closest('form')!);
  fireEvent.click(button('Delete Design System'));
  expect(document.activeElement).toBe(button('Weekly Triage'));
  fireEvent.click(button('Delete Weekly Triage'));
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Everything', pressed: true })
  );
});

it('hides cross-room-only views and matches and applies a projected mixed view in a room', () => {
  const onApply = openPanel(unread, [
    ['Garden Club', { ...defaults, waiting: 'include' }],
    ['Weekly Triage', { ...unread, agent: 'exclude' }],
  ]);
  expect(screen.queryByRole('button', { name: 'Garden Club' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Waiting on me' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Unread', pressed: false })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Weekly Triage', pressed: true }));
  expect(onApply).toHaveBeenCalledWith(unread);
  expect(screen.queryByRole('dialog')).toBeNull();
});
