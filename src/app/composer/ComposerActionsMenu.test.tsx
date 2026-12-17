// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Icons } from 'folds';
import { getDefaultStore } from 'jotai';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  conversationBehindPanelAtom,
  conversationCoveredAtom,
} from '../navigation/conversationCover';
import {
  ConversationViewContext,
  shownConversationViewsAtom,
} from '../navigation/conversationView';
import { DEBUG_MODE_KEY } from '../diagnostics/debugMode';
import { ComposerActionsMenu } from './ComposerActionsMenu';

// jsdom lays nothing out, so the trap would find no control to hold.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

const store = getDefaultStore();

afterEach(() => {
  cleanup();
  window.localStorage.removeItem(DEBUG_MODE_KEY);
  store.set(conversationCoveredAtom, false);
  store.set(conversationBehindPanelAtom, false);
  store.set(shownConversationViewsAtom, []);
});

/** Opens the menu, in the room page's composer unless `view` names another conversation view. */
const openMenu = (
  view?: string,
  onAttachAppLogs: () => void = () => undefined,
  onCreatePoll?: () => void
) => {
  const noop = () => undefined;
  render(
    <ConversationViewContext value={view}>
      <ComposerActionsMenu
        formattingOpen={false}
        onAttach={noop}
        onAttachAppLogs={onAttachAppLogs}
        onToggleFormatting={noop}
        onEmoji={noop}
        onCreatePoll={onCreatePoll}
      />
    </ConversationViewContext>
  );
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
};

const entryNames = () =>
  Array.from(screen.getByRole('menu').querySelectorAll('[role^="menuitem"]'), (entry) =>
    entry.textContent?.trim()
  );

describe('the composer actions menu', () => {
  it('keeps desktop formatting and Emoji outside the menu and names the voice shortcut', () => {
    const onSelect = vi.fn();
    render(
      <ComposerActionsMenu
        onAttach={() => undefined}
        onAttachAppLogs={() => undefined}
        voiceAction={{
          label: 'Record voice message',
          icon: Icons.Attachment,
          shortcut: 'voiceRecord',
          onSelect,
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
    expect(screen.getByRole('menuitem', { name: 'Attach files' })).toBeTruthy();
    expect(screen.queryByRole('menuitemcheckbox')).toBeNull();
    const voice = screen.getByRole('menuitem', { name: 'Record voice message' });
    expect(voice.getAttribute('aria-keyshortcuts')).toContain('Shift');
    fireEvent.click(voice);
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it('offers no app logs while debug mode is off', () => {
    openMenu();
    expect(entryNames()).toEqual(['Attach files', 'Formatting', 'Emoji']);
  });

  it('offers Create poll when enabled and runs it as the menu closes', () => {
    const onCreatePoll = vi.fn();
    openMenu(undefined, undefined, onCreatePoll);
    expect(entryNames()).toEqual(['Attach files', 'Create poll', 'Formatting', 'Emoji']);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Create poll' }));

    expect(onCreatePoll).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('offers Attach app logs while debug mode is on, and runs it as the menu closes', () => {
    window.localStorage.setItem(DEBUG_MODE_KEY, '1');
    const onAttachAppLogs = vi.fn();
    openMenu(undefined, onAttachAppLogs);
    expect(entryNames()).toEqual(['Attach files', 'Attach app logs', 'Formatting', 'Emoji']);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Attach app logs' }));

    expect(onAttachAppLogs).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each([
    ["a plugin's cover", conversationCoveredAtom],
    ['a side panel in its place', conversationBehindPanelAtom],
  ])('closes as %s hides the conversation', (_what, atom) => {
    openMenu();
    expect(screen.queryByRole('menu')).not.toBeNull();

    act(() => store.set(atom, true));
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it("stays open in another conversation view as a side panel hides the room's page", () => {
    store.set(shownConversationViewsAtom, [{ view: 'thread-view', roomId: '!room:example.org' }]);
    openMenu('thread-view');
    act(() => store.set(conversationBehindPanelAtom, true));
    expect(screen.queryByRole('menu')).not.toBeNull();
    // It closes as its side panel folds.
    act(() => store.set(shownConversationViewsAtom, []));
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
