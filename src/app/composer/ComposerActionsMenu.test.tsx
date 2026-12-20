// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Icon, Icons } from 'folds';
import { getDefaultStore } from 'jotai';
import { createEditor } from 'slate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  conversationBehindPanelAtom,
  conversationCoveredAtom,
} from '../navigation/conversationCover';
import {
  ConversationViewContext,
  shownConversationViewsAtom,
} from '../navigation/conversationView';
import { DEBUG_MODE_KEY, setDebugModeEnabled } from '../diagnostics/debugMode';
import { ComposerActionsMenu } from './ComposerActionsMenu';

// Exercise the real debug subscription without starting or clearing any recorders.
vi.mock('../diagnostics/flightRecorder', () => ({
  FLIGHT_RECORDER_CURRENT_KEY: 'test.flight.current',
  FLIGHT_RECORDER_ABNORMAL_KEY: 'test.flight.abnormal',
  installFlightRecorder: () => () => undefined,
}));
vi.mock('../diagnostics/deepTrace', () => ({
  initializeDeepTraceRecorder: vi.fn(),
  setDeepTraceEnabled: vi.fn(async () => true),
  clearDeepTrace: vi.fn(async () => undefined),
}));
vi.mock('../diagnostics/memorySampler', () => ({ startMemorySampler: vi.fn() }));

const store = getDefaultStore();

beforeEach(() => {
  // Give the menu buttons a layout box for the real focus trap in jsdom.
  const rect = new DOMRect(0, 0, 40, 32);
  vi.spyOn(HTMLButtonElement.prototype, 'getClientRects').mockReturnValue(
    Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) })
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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

const entryNames = (name?: string) =>
  Array.from(screen.getByRole('menu', { name }).querySelectorAll('[role^="menuitem"]'), (entry) =>
    entry.textContent?.trim()
  );

const expectIcon = (button: HTMLElement, src: typeof Icons.Plus) => {
  const { container } = render(<Icon src={src} />);
  expect(button.querySelector('svg')?.innerHTML).toBe(container.querySelector('svg')?.innerHTML);
};

describe('attachment choices', () => {
  it('opens the Home file picker directly while debug mode is off', () => {
    const onAttach = vi.fn();
    render(<ComposerActionsMenu attachOnly onAttach={onAttach} onAttachAppLogs={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Attach files' });
    expect(button.getAttribute('aria-haspopup')).toBeNull();
    expectIcon(button, Icons.PlusCircle);

    fireEvent.click(button);
    expect(onAttach).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it.each(['Home', 'desktop', 'phone'])(
    'runs both attachment choices synchronously and preserves focus behavior on %s',
    (surface) => {
      window.localStorage.setItem(DEBUG_MODE_KEY, '1');
      const beforeClose = () => expect(screen.getByRole('menu')).toBeDefined();
      const onAttach = vi.fn(beforeClose);
      const onAttachAppLogs = vi.fn(beforeClose);
      const callbacks = { onAttach, onAttachAppLogs };
      const desktop = surface === 'desktop';
      render(
        surface === 'Home' ? (
          <ComposerActionsMenu attachOnly {...callbacks} />
        ) : (
          <ComposerActionsMenu
            {...callbacks}
            editorOnTriggerDismiss={desktop ? createEditor() : undefined}
          />
        )
      );
      const name = surface === 'Home' ? 'Attach' : 'More actions';
      const trigger = screen.getByRole('button', { name });
      expect(trigger.getAttribute('aria-haspopup')).toBe('menu');
      expectIcon(trigger, surface === 'Home' ? Icons.PlusCircle : Icons.Plus);

      for (const [label, callback] of [
        ['Attach app logs', onAttachAppLogs],
        ['Attach files', onAttach],
      ] as const) {
        fireEvent.click(trigger);
        expect(entryNames(name)).toEqual(['Attach files', 'Attach app logs']);
        expect(callback).not.toHaveBeenCalled();
        const entry = screen.getByRole('menuitem', { name: label });
        entry.focus();
        expect(document.activeElement).toBe(entry);
        fireEvent.click(entry);
        expect(callback).toHaveBeenCalledOnce();
        expect(screen.queryByRole('menu')).toBeNull();
        expect(document.activeElement).toBe(desktop ? trigger : document.body);
      }
    }
  );

  it('follows live debug changes for Home and a conversation without optional controls', async () => {
    const callbacks = { onAttach: vi.fn(), onAttachAppLogs: vi.fn() };
    render(
      <>
        <ComposerActionsMenu attachOnly {...callbacks} />
        <ComposerActionsMenu {...callbacks} />
      </>
    );
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
    expect(entryNames()).toEqual(['Attach files']);

    await act(async () => {
      await setDebugModeEnabled(true);
    });
    expect(screen.getByRole('button', { name: 'Attach' }).getAttribute('aria-haspopup')).toBe(
      'menu'
    );
    expect(entryNames()).toEqual(['Attach files', 'Attach app logs']);

    await act(async () => {
      await setDebugModeEnabled(false);
    });
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeDefined();
    expect(entryNames()).toEqual(['Attach files']);
  });
});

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

  it('consumes Escape and restores focus when closing More actions', ({ onTestFinished }) => {
    const roomKeyDown = vi.fn();
    window.addEventListener('keydown', roomKeyDown);
    onTestFinished(() => window.removeEventListener('keydown', roomKeyDown));
    openMenu();
    const trigger = screen.getByRole('button', { name: 'More actions' });
    const entry = screen.getByRole('menuitem', { name: 'Attach files' });
    entry.focus();
    expect(document.activeElement).toBe(entry);

    fireEvent.keyDown(entry, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(roomKeyDown).not.toHaveBeenCalled();

    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(roomKeyDown).toHaveBeenCalledOnce();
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
