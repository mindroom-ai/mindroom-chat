// @vitest-environment jsdom
import React from 'react';
import { Provider, createStore } from 'jotai';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import '../ui/__tests__/kitSetup';
import { LONG_PRESS_MS } from '../lib/hooks/useLongPress';
import { CommandPaletteRenderer } from './CommandPaletteRenderer';
import { commandPaletteOpenAtom } from './commandPaletteState';
import type { CommandPaletteMessages } from './useCommandPaletteMessages';
import type { UseCommandPaletteRecall } from './useCommandPaletteRecall';
import type {
  CommandPaletteTab,
  CommandPaletteThreadItem,
  Executable,
} from './commandPaletteTypes';

const { hotkeyState, screenSizeState, sourceState, useCommandPaletteSourceMock } = vi.hoisted(
  () => {
    const state = {
      logoutAction: false,
      recallNotice: false,
      messagesDone: false,
      messageItems: [] as CommandPaletteMessages['items'],
      recallPending: false,
      recalledThreads: [] as Executable<CommandPaletteThreadItem>[],
      threads: [] as Executable<CommandPaletteThreadItem>[],
    };
    const screenSize = {
      value: 'Desktop',
    };

    return {
      hotkeyState: {
        apple: false,
        ios: false,
        matcher: undefined as ((event: KeyboardEvent) => boolean) | undefined,
      },
      screenSizeState: screenSize,
      sourceState: state,
      useCommandPaletteSourceMock: vi.fn((options?: { onLogout?: () => void }) => {
        const actions = state.logoutAction
          ? [
              {
                id: 'logout',
                kind: 'action',
                title: 'Logout',
                onSelect: options?.onLogout,
              },
            ]
          : [
              {
                id: 'action-settings',
                kind: 'action',
                title: 'Open Settings',
              },
              { id: 'theme', kind: 'action', title: 'Change theme', page: 'theme' },
            ];
        return {
          actions,
          commands: [],
          pages: {
            theme: { title: 'Theme', items: [] },
            'message-layout': { title: 'Message Layout', items: [] },
            language: { title: 'App Language', items: [] },
          },
          threads: state.threads,
          rooms: [],
          getUsers: () => [],
        };
      }),
    };
  }
);

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
});
afterAll(() => {
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
});

afterEach(() => {
  hotkeyState.apple = false;
  hotkeyState.ios = false;
  screenSizeState.value = 'Desktop';
  sourceState.logoutAction = false;
  sourceState.recallNotice = false;
  sourceState.messagesDone = false;
  sourceState.messageItems = [];
  sourceState.recallPending = false;
  vi.useRealTimers();
  sourceState.recalledThreads = [];
  sourceState.threads = [];
  useCommandPaletteSourceMock.mockClear();
});

vi.mock('../lib/user-agent', () => ({
  isMacOS: () => hotkeyState.apple,
  isIOS: () => hotkeyState.ios,
}));

vi.mock('./commandPaletteItems', () => ({
  useCommandPaletteSource: useCommandPaletteSourceMock,
}));

vi.mock('./useCommandPaletteMessages', () => ({
  isPaletteServerOnline: () => true,
  useSettledText: () => '',
  useCommandPaletteMessages: () => ({
    status: sourceState.messagesDone ? 'done' : 'idle',
    items: sourceState.messageItems,
    encryptedRooms: false,
    openSearchPage: () => undefined,
  }),
}));

vi.mock('./useCommandPaletteRecall', () => ({
  useCommandPaletteRecall: (({ text }, enabled) =>
    text && enabled && (sourceState.recallPending || sourceState.recalledThreads.length)
      ? { items: sourceState.recalledThreads, ready: !sourceState.recallPending }
      : undefined) satisfies UseCommandPaletteRecall,
}));

vi.mock('../threads/useInitializeShownThread', () => ({
  useInitializeShownThread: () => () => undefined,
}));

vi.mock('./useRecallNotice', () => ({
  useRecallNotice: (visible: boolean, focusField: () => void) =>
    visible && sourceState.recallNotice
      ? React.createElement(
          'div',
          null,
          React.createElement('button', { onClick: focusField }, 'Turn on'),
          React.createElement('button', null, 'Dismiss')
        )
      : undefined,
}));

vi.mock('./useCommandPalettePeople', () => ({
  useCommandPalettePeople: () => ({ status: 'idle', items: [] }),
}));

vi.mock('./useCommandPaletteHotkey', () => ({
  useCommandPaletteHotkey: (
    _opened: boolean,
    _setOpen: unknown,
    matcher: (event: KeyboardEvent) => boolean
  ) => {
    hotkeyState.matcher = matcher;
  },
}));

vi.mock('../lib/hooks/useScreenSize', () => ({
  ScreenSize: {
    Desktop: 'Desktop',
    Tablet: 'Tablet',
    Mobile: 'Mobile',
  },
  useScreenSizeContext: () => screenSizeState.value,
}));

vi.unmock('../ui/glass/GlassPrimitives');

vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({
    getCrypto: () => undefined,
    getUserId: () => '@me:example.org',
    getDeviceId: () => 'EXAMPLE',
  }),
}));

const renderRenderer = (open?: CommandPaletteTab) => {
  const store = createStore();
  store.set(commandPaletteOpenAtom, open);
  const view = () =>
    React.createElement(
      Provider,
      { store },
      React.createElement(
        'button',
        { onClick: () => store.set(commandPaletteOpenAtom, 'all') },
        'Open palette'
      ),
      React.createElement(CommandPaletteRenderer)
    );
  const { rerender } = render(view());
  return Object.assign(store, { showArrival: () => rerender(view()) });
};

const dialog = () => screen.getByRole('dialog', { name: 'Command palette' });
const field = () => within(dialog()).getByRole('combobox');
const shell = () => dialog().querySelector<HTMLElement>('[data-command-palette-shell]')!;

function press(key: string, init?: KeyboardEventInit) {
  fireEvent.keyDown(document.activeElement!, { key, ...init });
}

const thread = (threadId: string, sortRank: number): Executable<CommandPaletteThreadItem> => ({
  id: `thread:!room:example.org:${threadId}`,
  kind: 'thread',
  roomId: '!room:example.org',
  threadId,
  roomName: 'Room',
  summaryText: `Thread ${threadId}`,
  sortRank,
  onSelect: vi.fn(),
});

const touch = { clientX: 40, clientY: 60, identifier: 1 };
const nativePointer = { pointerType: 'touch', pointerId: -37, isPrimary: true };
const beginTouch = (target: Element) => {
  fireEvent.pointerDown(target, nativePointer);
  fireEvent.touchStart(target, { touches: [touch] });
  return () => fireEvent.touchEnd(target, { touches: [], changedTouches: [touch] });
};
const compatibilityClick = (target: Element) =>
  fireEvent(
    target,
    new PointerEvent('click', {
      bubbles: true,
      cancelable: true,
      detail: 1,
      pointerId: nativePointer.pointerId,
      pointerType: 'mouse',
    })
  );
const expireTap = () => {
  act(() => {
    vi.advanceTimersByTime(LONG_PRESS_MS + 60);
  });
};

const tapAtAllThreadCutoff = (query = '') => {
  hotkeyState.ios = true;
  screenSizeState.value = 'Mobile';
  const threads = Array.from({ length: 6 }, (_, i) => thread(`$${i}`, 6 - i));
  const pressed = threads[4]!;
  const promoted = threads[5]!;
  sourceState.threads = threads;
  const store = renderRenderer('all');
  if (query) fireEvent.change(field(), { target: { value: query } });
  const options = () =>
    within(dialog().querySelector('[data-section="threads"]')!).getAllByRole('option');
  const fifth = options()[4]!;
  const lift = beginTouch(fifth);

  const latestSelect = vi.fn();
  sourceState.threads = [
    ...threads.slice(0, 4),
    { ...pressed, onSelect: latestSelect },
    { ...promoted, sortRank: 7 },
  ];
  store.showArrival();
  expect(options()).toHaveLength(5);
  expect(options()[0]?.getAttribute('data-item-id')).toBe(promoted.id);
  expect(options()[4]).toBe(fifth);
  return { store, options, fifth, pressed, promoted, latestSelect, lift };
};

describe('CommandPaletteRenderer', () => {
  it('opens from the shared atom, keeps focus when Tab switches tabs, and restores it on Escape', async () => {
    const store = renderRenderer();
    const opener = screen.getByRole('button', { name: 'Open palette' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(useCommandPaletteSourceMock).not.toHaveBeenCalled();
    opener.focus();
    fireEvent.click(opener);
    expect(document.activeElement).toBe(field());
    expect(shell().parentElement?.style.paddingBlockStart).toBe('min(12vh, 96px)');

    press('Tab', { shiftKey: true });
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Actions');
    expect(document.activeElement).toBe(field());
    press('Tab');
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('All');

    fireEvent.change(field(), { target: { value: '@alice' } });
    press('Escape');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
    await waitFor(() => expect(document.activeElement).toBe(opener));
    fireEvent.click(opener);
    expect(field()).toHaveProperty('value', '');
  });

  it('opens the original thread when an arrival reranks the focused palette under a tap', () => {
    hotkeyState.ios = true;
    screenSizeState.value = 'Mobile';
    const first = thread('$a', 2);
    const second = thread('$b', 1);
    const third = thread('$c', 0);
    const recent = { ...thread('$recent', 0), recentVisitRank: 0 };
    sourceState.threads = [first, second, third, recent];
    const store = renderRenderer('threads');
    const order = () => within(dialog()).getAllByRole('option');
    const [recentOption, from, highlighted, arriving] = order();
    expect(from?.previousElementSibling?.getAttribute('data-subgroup')).toBe('other');
    const leaf = within(from!).getByText(first.summaryText);
    press('ArrowDown');
    press('ArrowDown');
    expect(highlighted?.getAttribute('aria-selected')).toBe('true');
    const viewport = within(dialog()).getByRole('tabpanel');
    const reveal = vi.mocked(HTMLElement.prototype.scrollIntoView);
    reveal.mockClear();
    reveal.mockImplementationOnce(() => {
      viewport.dispatchEvent(new Event('scroll'));
    });
    const lift = beginTouch(leaf);
    sourceState.threads = [first, second, { ...third, sortRank: 3 }, recent];
    store.showArrival();
    expect(order()).toEqual([recentOption, arriving, from, highlighted]);
    expect(reveal.mock.contexts).toEqual([highlighted]);
    expect(document.activeElement).toBe(field());
    expect(lift()).toBe(false);
    expect(first.onSelect).toHaveBeenCalledTimes(1);
    expect(second.onSelect).not.toHaveBeenCalled();
    expect(third.onSelect).not.toHaveBeenCalled();
    expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
  });

  it('blocks a late compatibility click on a neighbor but allows a new native click on its own row', () => {
    hotkeyState.ios = true;
    screenSizeState.value = 'Mobile';
    vi.useFakeTimers();
    const first = thread('$a', 2);
    const second = thread('$b', 1);
    sourceState.threads = [first, second];
    const store = renderRenderer('threads');
    const options = () => within(dialog()).getAllByRole('option');
    const [original, neighbor] = options();
    const lift = beginTouch(original!);

    sourceState.threads = [first, { ...second, sortRank: 3 }];
    store.showArrival();
    expect(options()).toEqual([neighbor, original]);
    expireTap();
    expect(lift()).toBe(true);
    expect(compatibilityClick(neighbor!)).toBe(false);
    expect(first.onSelect).not.toHaveBeenCalled();
    expect(second.onSelect).not.toHaveBeenCalled();
    expect(store.get(commandPaletteOpenAtom)).toBe('threads');

    const liftAgain = beginTouch(original!);
    expireTap();
    expect(liftAgain()).toBe(true);
    expect(compatibilityClick(within(original!).getByText(first.summaryText))).toBe(true);
    expect(first.onSelect).toHaveBeenCalledOnce();
    expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
  });

  it.each(['', 'Thread'])(
    'opens the fifth All thread when a reply pushes it below the cutoff (query %j)',
    (query) => {
      const { store, pressed, promoted, latestSelect, lift } = tapAtAllThreadCutoff(query);
      expect(lift()).toBe(false);
      expect(latestSelect).toHaveBeenCalledTimes(1);
      expect(pressed.onSelect).not.toHaveBeenCalled();
      expect(promoted.onSelect).not.toHaveBeenCalled();
      expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
    }
  );

  it('cancels a tap on window blur but not on focus moving within the palette', () => {
    hotkeyState.ios = true;
    const row = thread('$a', 1);
    sourceState.threads = [row];
    renderRenderer('threads');
    const option = within(dialog()).getByRole('option', { name: /Thread \$a/ });

    const liftAfterWindowBlur = beginTouch(option);
    fireEvent.blur(window);
    expect(liftAfterWindowBlur()).toBe(true);
    expect(row.onSelect).not.toHaveBeenCalled();

    const lift = beginTouch(option);
    expect(document.activeElement).toBe(field());
    act(() => option.focus());
    expect(document.activeElement).toBe(option);
    expect(lift()).toBe(false);
    expect(row.onSelect).toHaveBeenCalledOnce();
  });

  it.each(['pan', 'removal', 'tab change'])('drops the cutoff hold on %s', (reason) => {
    const { store, options, fifth, pressed, latestSelect, lift } = tapAtAllThreadCutoff();
    if (reason === 'pan') {
      fireEvent.touchMove(fifth, { touches: [{ ...touch, clientY: 90 }] });
      expect(options()).not.toContain(fifth);
    } else if (reason === 'removal') {
      sourceState.threads = sourceState.threads.filter(({ id }) => id !== pressed.id);
      store.showArrival();
      expect(options()).not.toContain(fifth);
    } else {
      fireEvent.click(within(dialog()).getByRole('tab', { name: 'Threads' }));
      expect(options()[5]).toBe(fifth);
    }
    expect(lift()).toBe(true);
    if (reason === 'tab change') expect(compatibilityClick(fifth)).toBe(false);
    expect(latestSelect).not.toHaveBeenCalled();
    expect(store.get(commandPaletteOpenAtom)).toBeDefined();
  });

  it.each([
    ['messages', 'stays eligible'],
    ['related', 'stays eligible'],
    ['messages', 'is withdrawn'],
  ] as const)(
    'opens the right thread when a pressed Recall title in %s %s as its local match rises',
    async (section, outcome) => {
      const withdrawn = outcome === 'is withdrawn';
      if (withdrawn) vi.useFakeTimers();
      hotkeyState.ios = true;
      screenSizeState.value = 'Mobile';
      const threads = Array.from({ length: 6 }, (_, i) => thread(`$${i}`, 6 - i));
      const promoted = threads[5]!;
      const openRecall = vi.fn(async () => true);
      const recalled = {
        ...promoted,
        summaryText: 'Recalled thread',
        onSelect: undefined,
        openRecall,
        related: section === 'related',
      };
      sourceState.threads = threads;
      sourceState.messagesDone = true;
      sourceState.recalledThreads = [recalled];
      const store = renderRenderer('all');
      fireEvent.change(field(), { target: { value: 'Thread' } });
      const option = within(dialog()).getByRole('option', { name: /Recalled thread/ });
      const group = option.closest('[role="group"]');
      expect(group?.getAttribute('data-section')).toBe(section);
      const lift = beginTouch(option);

      const latestRecall = vi.fn(async () => true);
      sourceState.threads = [...threads.slice(0, 5), { ...promoted, sortRank: 7 }];
      sourceState.recalledThreads = withdrawn
        ? []
        : [{ ...recalled, summaryText: 'Updated recalled thread', openRecall: latestRecall }];
      store.showArrival();
      if (withdrawn) {
        const replacement = within(dialog()).getByRole('option', { name: /Thread \$5/ });
        expect(replacement.closest('[data-section]')?.getAttribute('data-section')).toBe('threads');
        expect(dialog()).not.toContain(option);
        expect(lift()).toBe(true);
        expect(compatibilityClick(replacement)).toBe(false);
        expect(openRecall).not.toHaveBeenCalled();
        expect(promoted.onSelect).not.toHaveBeenCalled();

        expect(beginTouch(replacement)()).toBe(false);
        expect(promoted.onSelect).toHaveBeenCalledOnce();
        expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
        return;
      }
      expect(within(dialog()).getByRole('option', { name: /Updated recalled thread/ })).toBe(
        option
      );
      expect(option.closest('[role="group"]')).toBe(group);
      expect(within(dialog()).queryByRole('option', { name: /Thread \$5/ })).toBeNull();
      expect(lift()).toBe(false);
      expect(latestRecall).toHaveBeenCalledOnce();
      expect(openRecall).not.toHaveBeenCalled();
      expect(promoted.onSelect).not.toHaveBeenCalled();
      await waitFor(() => expect(store.get(commandPaletteOpenAtom)).toBeUndefined());
    }
  );

  it.each([false, true])(
    'preserves a mouse-pressed Messages option when Recall arrives (iOS: %s)',
    async (ios) => {
      hotkeyState.ios = ios;
      const serverOpen = vi.fn(async () => true);
      const openRecall = vi.fn(async () => true);
      const recalled = { ...thread('$a', 1), onSelect: undefined, openRecall };
      sourceState.messageItems = [
        {
          id: recalled.id,
          kind: 'message',
          senderName: 'Server title',
          roomName: recalled.roomName,
          snippet: recalled.summaryText,
          highlights: [],
          timestamp: 1_700_000_000_000,
          openRecall: serverOpen,
        },
      ];
      sourceState.messagesDone = true;
      sourceState.recallPending = true;
      const store = renderRenderer('all');
      fireEvent.change(field(), { target: { value: 'Thread' } });
      const option = within(dialog()).getByRole('option', { name: /Server title/ });
      const group = option.closest('[role="group"]');
      expect(group?.getAttribute('data-section')).toBe('messages');
      const mouse = { pointerType: 'mouse', pointerId: 1, isPrimary: true };
      fireEvent.pointerDown(option, mouse);
      fireEvent.mouseDown(option);

      sourceState.recalledThreads = [recalled];
      sourceState.recallPending = false;
      store.showArrival();
      expect(within(dialog()).getByRole('option', { name: /Thread \$a/ })).toBe(option);
      expect(option.closest('[role="group"]')).toBe(group);
      expect(option.getAttribute('data-kind')).toBe('thread');
      fireEvent.pointerUp(option, mouse);
      fireEvent.mouseUp(option);
      fireEvent(option, new PointerEvent('click', { ...mouse, bubbles: true, detail: 1 }));
      expect(serverOpen).not.toHaveBeenCalled();
      expect(openRecall).toHaveBeenCalledOnce();
      await waitFor(() => expect(store.get(commandPaletteOpenAtom)).toBeUndefined());
    }
  );

  it('drops a withdrawn Recall title without retargeting its tap or Enter in Messages', () => {
    hotkeyState.ios = true;
    screenSizeState.value = 'Mobile';
    const local = thread('$a', 1);
    const openRecall = vi.fn(async () => true);
    sourceState.threads = [local];
    sourceState.recalledThreads = [
      { ...local, summaryText: 'Recalled thread', onSelect: undefined, openRecall },
    ];
    sourceState.messagesDone = true;
    const store = renderRenderer('messages');
    fireEvent.change(field(), { target: { value: 'Thread' } });
    const option = within(dialog()).getByRole('option', { name: /Recalled thread/ });
    expect(field().getAttribute('aria-activedescendant')).toBe(option.id);
    const lift = beginTouch(option);

    sourceState.recalledThreads = [];
    store.showArrival();
    expect(dialog()).not.toContain(option);
    expect(within(dialog()).queryByRole('option', { name: /Thread \$a/ })).toBeNull();
    expect(field().hasAttribute('aria-activedescendant')).toBe(false);
    expect(lift()).toBe(true);
    press('Enter');
    expect(store.get(commandPaletteOpenAtom)).toBe('messages');

    const search = within(dialog()).getByRole('option', { name: /See all results/ });
    expect(compatibilityClick(search)).toBe(false);
    expect(openRecall).not.toHaveBeenCalled();
    expect(local.onSelect).not.toHaveBeenCalled();
    expect(store.get(commandPaletteOpenAtom)).toBe('messages');

    fireEvent.pointerDown(search, nativePointer);
    expect(compatibilityClick(search)).toBe(true);
    expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
  });

  it('does not activate a paint-only Recall row on lift after that row becomes a real result', async () => {
    hotkeyState.ios = true;
    screenSizeState.value = 'Mobile';
    const oldRecall = vi.fn(async () => true);
    const recalled = { ...thread('$a', 1), onSelect: undefined, openRecall: oldRecall };
    sourceState.recalledThreads = [recalled];
    sourceState.messagesDone = true;
    const store = renderRenderer('messages');
    fireEvent.change(field(), { target: { value: 'Thread' } });
    const result = () => within(dialog()).getByRole('option', { name: /Thread \$a/ });
    const option = result();
    expect(field().getAttribute('aria-activedescendant')).toBe(option.id);

    sourceState.recalledThreads = [];
    sourceState.recallPending = true;
    fireEvent.change(field(), { target: { value: 'Thread newer' } });
    expect(result()).toBe(option);
    expect(field().hasAttribute('aria-activedescendant')).toBe(false);
    const lift = beginTouch(option);

    const currentRecall = vi.fn(async () => true);
    sourceState.recalledThreads = [{ ...recalled, openRecall: currentRecall }];
    sourceState.recallPending = false;
    store.showArrival();
    expect(result()).toBe(option);
    expect(field().getAttribute('aria-activedescendant')).toBe(option.id);
    expect(lift()).toBe(true);
    expect(compatibilityClick(option)).toBe(false);
    expect(oldRecall).not.toHaveBeenCalled();
    expect(currentRecall).not.toHaveBeenCalled();

    expect(beginTouch(option)()).toBe(false);
    expect(currentRecall).toHaveBeenCalledOnce();
    await waitFor(() => expect(store.get(commandPaletteOpenAtom)).toBeUndefined());
  });

  it.each(['Recall', 'local again', 'Recall after expiry'])(
    'discards a stale touch when a thread option changes source to %s',
    async (source) => {
      hotkeyState.ios = true;
      screenSizeState.value = 'Mobile';
      if (source === 'Recall after expiry') vi.useFakeTimers();
      const local = { ...thread('$a', 1), summaryText: 'Observatory' };
      sourceState.threads = [local];
      const store = renderRenderer('threads');
      fireEvent.change(field(), { target: { value: 'Observatory' } });
      const result = () => within(dialog()).getByRole('option', { name: /Observatory/ });
      const option = result();
      const lift = beginTouch(option);

      const openRecall = vi.fn(async () => true);
      sourceState.threads = [{ ...local, summaryText: 'Bananas' }];
      sourceState.recalledThreads = [{ ...local, onSelect: undefined, openRecall }];
      store.showArrival();
      expect(result()).toBe(option);
      if (source === 'local again') {
        sourceState.threads = [local];
        sourceState.recalledThreads = [];
        store.showArrival();
        expect(result()).toBe(option);
      }
      if (source === 'Recall after expiry') {
        expireTap();
        vi.useRealTimers();
      }

      expect(lift()).toBe(true);
      expect(compatibilityClick(option)).toBe(false);
      expect(openRecall).not.toHaveBeenCalled();
      expect(local.onSelect).not.toHaveBeenCalled();
      expect(store.get(commandPaletteOpenAtom)).toBe('threads');

      expect(beginTouch(option)()).toBe(false);
      expect(openRecall).toHaveBeenCalledTimes(source === 'local again' ? 0 : 1);
      expect(local.onSelect).toHaveBeenCalledTimes(source === 'local again' ? 1 : 0);
      await waitFor(() => expect(store.get(commandPaletteOpenAtom)).toBeUndefined());
    }
  );

  it('opens a recent thread when its title hydrates and another option appears during the tap', () => {
    hotkeyState.ios = true;
    screenSizeState.value = 'Mobile';
    const recent = {
      ...thread('$recent', 1),
      summaryText: 'Encrypted thread',
      isFallbackSummary: true,
      recentVisitRank: 0,
    };
    sourceState.threads = [recent];
    const store = renderRenderer('threads');
    const option = within(dialog()).getByRole('option', { name: /Encrypted thread/ });
    const fallback = within(option).getByText('Encrypted thread');
    // jsdom does not hit-test; the iOS CSS targets the option, not its changing title.
    const lift = beginTouch(option);

    const arrival = thread('$new', 2);
    sourceState.threads = [
      { ...recent, summaryText: 'Recovering the observatory', isFallbackSummary: false },
      arrival,
    ];
    store.showArrival();
    expect(within(dialog()).getByRole('option', { name: /Recovering the observatory/ })).toBe(
      option
    );
    expect(within(dialog()).getByRole('option', { name: /Thread \$new/ })).toBeTruthy();
    expect(option).not.toContain(fallback);
    expect(lift()).toBe(false);
    expect(recent.onSelect).toHaveBeenCalledOnce();
    expect(arrival.onSelect).not.toHaveBeenCalled();
    expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
  });

  it('keeps empty All unchanged and takes Tab to the notice only from Messages', () => {
    sourceState.recallNotice = true;
    renderRenderer('all');
    const turnOn = () => screen.getByRole('button', { name: 'Turn on' });
    expect(dialog().querySelector('[data-section="messages"]')).toBeNull();
    fireEvent.change(field(), { target: { value: 'sample' } });
    expect(turnOn()).toBeDefined();
    press('Tab');
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Rooms');
    expect(document.activeElement).toBe(field());
    fireEvent.click(screen.getByRole('tab', { name: 'Messages' }));
    press('Tab');
    expect(document.activeElement).toBe(turnOn());
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Messages');
    fireEvent.click(turnOn());
    expect(document.activeElement).toBe(field());
  });

  it('keeps focus in a sub-page on Tab and goes back on Escape before closing', () => {
    renderRenderer('actions');
    fireEvent.change(field(), { target: { value: 'change theme' } });
    press('Enter');
    expect(field().getAttribute('aria-label')).toBe('Theme');
    press('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(field());
    press('Tab');
    expect(document.activeElement).toBe(field());
    press('Escape');
    expect(field()).toHaveProperty('value', 'change theme');
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Actions');
  });

  it('dismisses from a primary backdrop press, not from presses inside the shell', () => {
    const store = renderRenderer('all');
    const frame = shell().parentElement!;
    fireEvent.pointerDown(shell(), { button: 0, isPrimary: true });
    fireEvent.pointerDown(frame, { button: 2, isPrimary: true });
    expect(store.get(commandPaletteOpenAtom)).toBe('all');
    fireEvent.pointerDown(frame, { button: 0, isPrimary: true });
    expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
  });

  it('sizes the mobile sheet from its layer, not the viewport, and closes from its header', () => {
    screenSizeState.value = 'Mobile';
    const store = renderRenderer('all');
    const { style, parentElement: frame } = shell();
    // Viewport units change at different moments while the keyboard opens.
    expect(`${style.cssText} ${frame?.style.cssText}`).not.toMatch(/\d[sdl]?vh/);
    expect(style.width).toBe('100vw');
    expect(frame?.style.blockSize).toBe('100%');
    expect(frame?.closest('[data-fill-frame]')).not.toBeNull();
    expect(frame?.style.justifyContent).toBe('flex-end');
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Close command palette' }));
    expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
  });

  it('hands focus to a single named logout dialog, which Escape dismisses', async () => {
    sourceState.logoutAction = true;
    const store = renderRenderer('actions');
    fireEvent.change(field(), { target: { value: 'logout' } });
    press('Enter');
    expect(store.get(commandPaletteOpenAtom)).toBeUndefined();
    const confirmation = screen.getByRole('dialog', { name: 'Logout' });
    expect(screen.getAllByRole('dialog')).toEqual([confirmation]);
    await waitFor(() => expect(document.activeElement).toBe(confirmation));
    press('Escape');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens with the modifier its label names, where the user agent says Mac and the platform does not', () => {
    renderRenderer();
    const shortcut = (modifier: 'metaKey' | 'ctrlKey') =>
      hotkeyState.matcher?.({
        key: 'k',
        code: 'KeyK',
        altKey: false,
        shiftKey: false,
        metaKey: modifier === 'metaKey',
        ctrlKey: modifier === 'ctrlKey',
      } as KeyboardEvent);
    expect(shortcut('ctrlKey')).toBe(true);
    expect(shortcut('metaKey')).toBe(false);
    hotkeyState.apple = true;
    expect(shortcut('metaKey')).toBe(true);
    expect(shortcut('ctrlKey')).toBe(false);
  });

  it('opens on the tab the atom names, such as Messages from the search shortcut', () => {
    const store = renderRenderer();
    act(() => store.set(commandPaletteOpenAtom, 'messages'));
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Messages');
  });
});
