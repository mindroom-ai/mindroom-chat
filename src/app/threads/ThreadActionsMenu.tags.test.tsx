// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { FocusTrap } from 'focus-trap-react';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadActionsMenu } from './ThreadActionsMenu';

// A phone's thread menu holds the tags at its top. A tag write there does not hold the menu open,
// and removing a tag with its focused ✕ leaves the focus on the tags section.

vi.mock('../triggers/useClientTriggers', () => import('../triggers/useRoomTriggers.test.shared'));
vi.mock('./fork/useStartThreadFork', () => ({ useStartThreadFork: () => () => undefined }));
vi.mock('../matrix/hooks/useRoomThreadMode', () => ({ useRoomThreadMode: () => undefined }));
vi.mock('../ui/styles/Motion.css', () => ({
  motion: { duration: { Normal: '0ms', Fast: '0ms' }, easing: { Standard: 'linear' } },
}));

const state = vi.hoisted(() => ({
  displayTags: ['flaky', 'uploads', 'networking'],
  canEdit: true,
  updating: false,
  finish: (): void => undefined,
  removeTag: vi.fn(),
}));
vi.mock('./tags/useThreadTags', () => ({
  useThreadTags: () => ({
    displayTags: state.displayTags,
    availableTags: ['urgent', 'review'],
    canEdit: state.canEdit,
    isResolved: false,
  }),
}));
vi.mock('./tags/useMutateThreadTags', () => ({
  useMutateThreadTags: () => ({
    updating: state.updating,
    error: null,
    removeTag: state.removeTag,
    addTag: vi.fn(),
  }),
}));
vi.mock('../event-store/threads/useThreadPinning', () => ({
  useThreadPinning: () => ({ pinnedEventIds: [], canPin: false, updating: false }),
}));
vi.mock('../matrix/hooks/useMatrixClient', async () => {
  const { createClient } = await import('matrix-js-sdk');
  const mx = createClient({ baseUrl: 'https://example.org' });
  vi.spyOn(mx, 'getSafeUserId').mockReturnValue('@me:test');
  return { useMatrixClient: () => mx };
});
vi.mock('../matrix/hooks/usePowerLevels', async (original) => ({
  ...(await original<typeof import('../matrix/hooks/usePowerLevels')>()),
  usePowerLevels: () => ({}),
}));
vi.mock('../matrix/hooks/useRoomCreators', () => ({ useRoomCreators: () => new Set() }));
vi.mock('../matrix/hooks/useRoomMembers', () => ({ useRoomMembers: () => [] }));
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealFocusTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: React.ComponentProps<typeof FocusTrap>) => (
      <RealFocusTrap
        {...props}
        focusTrapOptions={{
          ...focusTrapOptions,
          delayInitialFocus: false,
          // JSDOM has no layout; retain the real keyboard and focus behavior.
          tabbableOptions: { displayCheck: 'none' },
        }}
      />
    ),
  };
});
vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  PopOut: ({ children, content, anchor }: React.ComponentProps<typeof import('folds').PopOut>) => (
    <>
      {children}
      {anchor ? content : null}
    </>
  ),
  Overlay: ({ children }: { children: React.ReactNode }) => children,
}));

const rootEvent = new MatrixEvent({
  event_id: '$root',
  room_id: '!room:test',
  type: 'm.room.message',
  sender: '@me:test',
  origin_server_ts: 1,
  content: { msgtype: 'm.text', body: 'Thread root' },
});
const room = {
  roomId: '!room:test',
  getMyMembership: () => 'join',
  getThread: () => undefined,
  findEventById: () => rootEvent,
  currentState: { maySendEvent: () => true },
} as unknown as Room;

describe('ThreadActionsMenu tags at its top', () => {
  let root: Root;
  let host: HTMLDivElement;
  const onClose = vi.fn();
  const renderMenu = (tagsAtTop = true) =>
    act(() =>
      root.render(
        <ThreadActionsMenu
          room={room}
          rootId="$root"
          tagsAtTop={tagsAtTop}
          anchor={{ x: 1, y: 1, width: 1, height: 1 }}
          onClose={onClose}
        />
      )
    );
  const removeButton = (tag: string) =>
    host.querySelector<HTMLButtonElement>(`[data-thread-menu-tags] [title="${tag}"] button`);
  /** Removes `tag` with its focused ✕; the write stays pending until `settle`. */
  const removeFocused = (tag: string) => {
    renderMenu();
    const button = removeButton(tag)!;
    act(() => button.focus());
    act(() => button.click());
    expect(state.removeTag).toHaveBeenCalledWith('$root', tag);
    renderMenu();
  };
  const settle = async (left: string[]) => {
    state.displayTags = left;
    state.updating = false;
    renderMenu();
    await act(async () => state.finish());
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    state.displayTags = ['flaky', 'uploads', 'networking'];
    state.canEdit = true;
    state.updating = false;
    state.removeTag.mockImplementation(() => {
      state.updating = true;
      return new Promise<void>((resolve) => {
        state.finish = resolve;
      });
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('opens Tags inside the same menu, and Back or Escape restores the Add tag button', async () => {
    renderMenu();
    const menu = host.querySelector('[role="menu"]');
    const add = () => host.querySelector<HTMLButtonElement>('[data-add-thread-tag]')!;
    const escape = () =>
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
      });

    for (const leave of [
      () => act(() => host.querySelector<HTMLButtonElement>('[aria-label="Back"]')!.click()),
      escape,
    ]) {
      act(() => add().click());
      const input = host.querySelector('input[aria-label="Filter or create tag"]');
      expect(input).not.toBeNull();
      expect(document.activeElement).toBe(input);
      expect([...host.querySelectorAll('[role="menu"]')]).toEqual([menu]);
      expect(removeButton('uploads')).not.toBeNull();
      expect(menu?.querySelector('[data-thread-action="copy"]')).toBeNull();

      leave();
      expect(input?.isConnected).toBe(false);
      expect(document.activeElement).toBe(add());
      expect(host.querySelector('[role="menu"]')).toBe(menu);
      expect(onClose).not.toHaveBeenCalled();
    }

    escape();
    await act(async () => undefined);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('moves focus from the Edit tags filter through suggestions in the same dialog', () => {
    renderMenu(false);
    act(() => host.querySelector<HTMLButtonElement>('[data-thread-action="tags"]')!.click());
    const dialog = host.querySelector('[role="dialog"][aria-label="Edit tags"]')!;
    const input = dialog.querySelector<HTMLInputElement>(
      'input[aria-label="Filter or create tag"]'
    )!;
    const suggestion = (name: string) =>
      [...dialog.querySelectorAll('button')].find((button) => button.textContent === name);
    const press = (key: string) =>
      act(() => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        );
      });

    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(input);
    press('ArrowDown');
    expect(document.activeElement).toBe(suggestion('urgent'));
    press('ArrowDown');
    expect(document.activeElement).toBe(suggestion('review'));
    press('ArrowUp');
    expect(document.activeElement).toBe(suggestion('urgent'));
    act(() => input.focus());
    press('ArrowUp');
    expect(document.activeElement).toBe(suggestion('review'));
  });

  it('returns to the main menu when editing becomes unavailable and stays there when it returns', () => {
    state.displayTags = [];
    renderMenu();
    const add = () => host.querySelector<HTMLButtonElement>('[data-add-thread-tag]');
    const editor = () => host.querySelector('input[aria-label="Filter or create tag"]');
    const copy = () => host.querySelector('[data-thread-action="copy"]');

    act(() => add()!.click());
    expect(editor()).not.toBeNull();
    expect(copy()).toBeNull();

    state.canEdit = false;
    renderMenu();
    expect(editor()).toBeNull();
    expect(add()).toBeNull();
    expect(copy()).not.toBeNull();

    state.canEdit = true;
    renderMenu();
    expect(editor()).toBeNull();
    expect(add()).not.toBeNull();
    expect(copy()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes on Escape while a tag removal is still being saved', async () => {
    removeFocused('uploads');
    expect(state.updating).toBe(true);
    // Escape comes from the tags section, which holds the focus while the save runs.
    expect(document.activeElement).toBe(tagSection());
    act(() => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    await act(async () => undefined);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('closes on a press outside while a tag removal is still being saved', async () => {
    removeFocused('uploads');
    act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    await act(async () => undefined);
    expect(onClose).toHaveBeenCalledOnce();
  });

  const tagSection = () => host.querySelector<HTMLElement>('[data-thread-menu-tags]');

  it('moves the focus to the tags section when its focused ✕ is pressed, and keeps it there', async () => {
    removeFocused('uploads');
    expect(document.activeElement).toBe(tagSection());
    expect(tagSection()!.getAttribute('role')).toBe('group');
    expect(tagSection()!.querySelector('button[aria-label="Add tag"]')).not.toBeNull();
    expect(tagSection()!.tabIndex).toBe(-1);
    // The client shows the pending removal at once.
    state.displayTags = ['flaky', 'networking'];
    renderMenu();
    expect(document.activeElement).toBe(tagSection());
    // The other ✕es stay while the save runs, and wait for it.
    expect(removeButton('networking')!.getAttribute('aria-disabled')).toBe('true');
    await settle(['flaky', 'networking']);
    expect(document.activeElement).toBe(tagSection());
  });

  it('keeps the focus on the tags section after removing the only tag', async () => {
    state.displayTags = ['flaky'];
    removeFocused('flaky');
    state.displayTags = [];
    renderMenu();
    expect(document.activeElement).toBe(tagSection());
    await settle([]);
    expect(document.activeElement).toBe(tagSection());
  });

  it('keeps the focus on the tags section when the removal fails', async () => {
    removeFocused('uploads');
    state.displayTags = ['flaky', 'networking'];
    renderMenu();
    // The save fails: the tag comes back.
    await settle(['flaky', 'uploads', 'networking']);
    expect(document.activeElement).toBe(tagSection());
  });

  it('leaves a focus outside the tags section where it is', async () => {
    renderMenu();
    const copy = host.querySelector<HTMLButtonElement>('[data-thread-action="copy"]')!;
    act(() => copy.focus());
    act(() => removeButton('uploads')!.click());
    renderMenu();
    expect(document.activeElement).toBe(copy);
    await settle(['flaky', 'networking']);
    expect(document.activeElement).toBe(copy);
  });
});
