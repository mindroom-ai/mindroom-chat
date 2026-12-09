// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conversationBehindPanelAtom } from '../navigation/conversationCover';
import type { RoomViewMode } from '../navigation/roomViewMode';
import { SecondThreadContext, type SecondThreadControl } from '../navigation/secondThread';
import { ShortcutRoot } from '../shell/shortcuts/ShortcutRoot';
import { usesCommandKey, type ShortcutId } from '../shortcuts/shortcuts';
import { runShortcut } from '../shortcuts/useShortcut';
import { lastExitedThreadAtom } from '../threads/lastExitedThread';
import {
  compactCardNavigation,
  compactCardsIn,
  focusCompactCard,
} from '../threads/overview/compactCardKeys';
import { useThreadKeys } from './useThreadKeys';

vi.mock('../shell/shortcuts/ShortcutHelpDialog', () => ({ ShortcutHelpDialog: () => null }));
vi.mock('../shell/shortcuts/ShortcutHints', () => ({
  ShortcutHints: () => null,
  useShortcutHintHold: () => false,
}));
vi.mock('../composer/voiceHoldShortcut', () => ({ useVoiceHoldShortcut: () => undefined }));

const ROOM = '!room:server';
const onExitThread = vi.fn();
const onOpenThread = vi.fn();
const onFocusComposer = vi.fn();
const onFocusThread = vi.fn();
const opened = vi.fn();
let store = createStore();
let area: HTMLElement;

const card = (id: string): HTMLElement =>
  area.querySelector<HTMLElement>(`[data-thread-root-id="${id}"]`)!;

const mount = (
  openThreadId?: string,
  viewMode: RoomViewMode = 'compact',
  second?: SecondThreadControl
) =>
  renderHook(
    ({ threadId }: { threadId: string | undefined }) =>
      useThreadKeys({
        roomId: ROOM,
        areaRef: { current: area },
        openThreadId: threadId,
        viewMode,
        onOpenThread,
        onExitThread,
        onFocusComposer,
        onFocusThread,
      }),
    {
      initialProps: { threadId: openThreadId },
      wrapper: ({ children }: { children: ReactNode }) => (
        <Provider store={store}>
          <SecondThreadContext value={second}>{children}</SecondThreadContext>
        </Provider>
      ),
    }
  );

const press = (id: ShortcutId, init: KeyboardEventInit = {}): boolean =>
  runShortcut(id, new KeyboardEvent('keydown', init));

const registerNavigation = () => {
  const scroller = area.querySelector('[data-compact-room-view]');
  if (!scroller) return;
  const ids = compactCardsIn(scroller)
    .map((el) => el.dataset.threadRootId)
    .filter((id): id is string => Boolean(id));
  compactCardNavigation.set(scroller, {
    ids,
    focus: (id) =>
      focusCompactCard(compactCardsIn(scroller).find((el) => el.dataset.threadRootId === id)),
  });
};

beforeEach(() => {
  store = createStore();
  area = document.createElement('div');
  area.innerHTML = `<div data-compact-room-view="true">${['$a', '$b', '$c']
    .map((id) => `<button data-thread-root-id="${id}"></button>`)
    .join('')}</div>`;
  registerNavigation();
  area.addEventListener('click', (event) =>
    opened((event.target as HTMLElement).dataset.threadRootId)
  );
  document.body.append(area);
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  vi.clearAllMocks();
  onFocusComposer.mockReset();
});

describe('useThreadKeys', () => {
  it('moves the focus into the cards and through them', () => {
    mount();
    expect(press('nextThread')).toBe(true);
    expect(document.activeElement).toBe(card('$a'));
    expect(press('nextThread')).toBe(true);
    expect(document.activeElement).toBe(card('$b'));
    expect(press('previousThread')).toBe(true);
    expect(document.activeElement).toBe(card('$a'));
    expect(onOpenThread).not.toHaveBeenCalled();
  });

  it('steps beside the open thread even when it and both neighbours are off-window', () => {
    const scroller = area.querySelector('[data-compact-room-view]')!;
    const focus = vi.fn(() => true);
    compactCardNavigation.set(scroller, { ids: ['$a', '$b', '$c', '$d', '$e', '$f'], focus });
    try {
      mount('$e');
      expect(press('nextThread')).toBe(true);
      expect(press('previousThread')).toBe(true);
      expect(focus.mock.calls).toEqual([['$f'], ['$d']]);
    } finally {
      compactCardNavigation.delete(scroller);
    }
  });

  it('starts beside the thread just left', () => {
    store.set(lastExitedThreadAtom, { roomId: ROOM, threadId: '$b' });
    mount();
    expect(press('nextThread')).toBe(true);
    expect(document.activeElement).toBe(card('$c'));
  });

  it('goes one level in: to the cards, then into the focused card', () => {
    mount();
    expect(press('openThread')).toBe(true);
    expect(document.activeElement).toBe(card('$a'));
    expect(press('openThread')).toBe(true);
    expect(opened).toHaveBeenCalledWith('$a');
    expect(onOpenThread).not.toHaveBeenCalled();
  });

  describe('Mod+Enter', () => {
    const open = vi.fn();
    const offers = vi.fn((_roomId: string, rootId: string) => rootId === '$b');
    const key = () =>
      fireEvent.keyDown(document.activeElement!, {
        key: 'Enter',
        ctrlKey: !usesCommandKey(),
        metaKey: usesCommandKey(),
      });

    beforeEach(() => {
      render(<ShortcutRoot />);
    });

    it('opens the focused card in the second column and cancels native button activation', () => {
      mount('$a', 'compact', { offers, open });
      card('$b').focus();
      expect(key()).toBe(false);
      expect(offers).toHaveBeenCalledWith(ROOM, '$b');
      expect(open).toHaveBeenCalledExactlyOnceWith(ROOM, '$b');
      expect(opened).not.toHaveBeenCalled();
    });

    it('does not consume the key when no visible focused card is offered', () => {
      mount('$a', 'compact', { offers, open });
      expect(key()).toBe(true);
      card('$a').focus();
      expect(key()).toBe(true);
      card('$b').focus();
      store.set(conversationBehindPanelAtom, true);
      expect(key()).toBe(true);
      store.set(conversationBehindPanelAtom, false);
      card('$b').setAttribute('inert', '');
      expect(key()).toBe(true);
      expect(offers).toHaveBeenCalledExactlyOnceWith(ROOM, '$a');
      expect(open).not.toHaveBeenCalled();
    });

    it('leaves Enter alone when there is no second column', () => {
      mount();
      card('$b').focus();
      expect(key()).toBe(true);
    });
  });

  it('goes to the card of the thread just left, and opens that thread where no cards show', () => {
    store.set(lastExitedThreadAtom, { roomId: ROOM, threadId: '$b' });
    mount();
    expect(press('openThread')).toBe(true);
    expect(document.activeElement).toBe(card('$b'));
    card('$b').blur();
    area.innerHTML = '';
    expect(press('openThread')).toBe(true);
    expect(onOpenThread).toHaveBeenCalledWith('$b');
    store.set(lastExitedThreadAtom, null);
    expect(press('openThread')).toBe(false);
  });

  it('goes one level out: from the thread to its card, then to the composer', () => {
    const { rerender } = mount('$b');
    expect(press('leaveThread')).toBe(true);
    expect(onExitThread).toHaveBeenCalledTimes(1);
    // The room shows without the thread a moment later.
    rerender({ threadId: undefined });
    expect(document.activeElement).toBe(card('$b'));
    // A room without a composer has nowhere further out: the keys stay the browser's.
    expect(press('leaveThread')).toBe(false);
    expect(document.activeElement).toBe(card('$b'));
    const composer = document.createElement('button');
    document.body.append(composer);
    onFocusComposer.mockImplementation(() => composer.focus());
    expect(press('leaveThread')).toBe(true);
    expect(document.activeElement).toBe(composer);
    composer.blur();
    expect(press('leaveThread')).toBe(false);
  });

  it("goes into the open thread from that thread's own card beside it", () => {
    mount('$b');
    card('$b').focus();
    expect(press('openThread')).toBe(true);
    expect(onFocusThread).toHaveBeenCalledTimes(1);
    expect(opened).not.toHaveBeenCalled();
    // Another thread's card opens that thread.
    card('$c').focus();
    expect(press('openThread')).toBe(true);
    expect(opened).toHaveBeenCalledWith('$c');
    expect(onFocusThread).toHaveBeenCalledTimes(1);
  });

  it('leaves the focus alone when the thread closed another way', () => {
    const { rerender } = mount('$b');
    rerender({ threadId: undefined });
    expect(document.activeElement).toBe(document.body);
  });

  it("moves the focus to the left thread's card from another card beside the thread", () => {
    const scroller = area.querySelector('[data-compact-room-view]')!;
    const focus = vi.fn(() => true);
    compactCardNavigation.set(scroller, { ids: ['$a', '$b', '$c'], focus });
    try {
      const { rerender } = mount('$b');
      card('$c').focus();
      expect(press('leaveThread')).toBe(true);
      rerender({ threadId: undefined });
      expect(focus).toHaveBeenCalledWith('$b');
    } finally {
      compactCardNavigation.delete(scroller);
    }
  });

  it('leaves the focus alone when the reader moved it before the thread closed', () => {
    const elsewhere = document.createElement('button');
    document.body.append(elsewhere);
    const { rerender } = mount('$b');
    expect(press('leaveThread')).toBe(true);
    elsewhere.focus();
    rerender({ threadId: undefined });
    expect(document.activeElement).toBe(elsewhere);
  });

  describe("a left thread's card that shows a pass later in the same task", () => {
    // Under a thread that fills the page the room has no cards.
    let cards: string;
    const otherwise = vi.fn();
    beforeEach(() => {
      cards = area.innerHTML;
      area.innerHTML = '';
    });
    /** The room shows without the thread, and the page asks for the focus the thread left. */
    const leave = (byKey = true) => {
      const { rerender, result } = mount('$b');
      if (byKey) expect(press('leaveThread')).toBe(true);
      rerender({ threadId: undefined });
      result.current(otherwise);
    };

    it('takes the focus, which the page gives to nothing else', async () => {
      leave();
      expect(otherwise).not.toHaveBeenCalled();
      area.innerHTML = cards;
      registerNavigation();
      await Promise.resolve();
      expect(document.activeElement).toBe(card('$b'));
      expect(otherwise).not.toHaveBeenCalled();
    });

    it('leaves the focus to the page when it does not show, after its pass', async () => {
      leave();
      area.innerHTML =
        '<div data-compact-room-view="true"><button data-thread-root-id="$a"></button></div>';
      registerNavigation();
      expect(otherwise).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(otherwise).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(document.body);
    });

    it('leaves the focus on a control that took it meanwhile', async () => {
      const search = document.createElement('input');
      document.body.append(search);
      leave();
      search.focus();
      area.innerHTML = cards;
      registerNavigation();
      await Promise.resolve();
      expect(document.activeElement).toBe(search);
      expect(otherwise).toHaveBeenCalledTimes(1);
    });

    it('leaves the focus to the page at once when the keys did not close the thread', () => {
      leave(false);
      expect(otherwise).toHaveBeenCalledTimes(1);
    });
  });

  it('beside an open thread, starts at the card beside that thread', () => {
    mount('$b');
    expect(press('nextThread')).toBe(true);
    expect(document.activeElement).toBe(card('$c'));
    expect(onOpenThread).not.toHaveBeenCalled();
  });

  it('keeps the keys for the browser under a thread that fills the page', () => {
    area.innerHTML = '';
    mount('$b');
    expect(press('nextThread')).toBe(false);
    expect(press('previousThread')).toBe(false);
    expect(onOpenThread).not.toHaveBeenCalled();
  });

  it('opens no thread in the Classic view', () => {
    area.innerHTML = '';
    store.set(lastExitedThreadAtom, { roomId: ROOM, threadId: '$b' });
    mount(undefined, 'classic');
    expect(press('openThread')).toBe(false);
    expect(onOpenThread).not.toHaveBeenCalled();
  });

  it('leaves a thread behind a side panel alone', () => {
    area.innerHTML = '';
    store.set(conversationBehindPanelAtom, true);
    mount('$b');
    expect(press('leaveThread')).toBe(false);
    expect(onExitThread).not.toHaveBeenCalled();
  });
});
