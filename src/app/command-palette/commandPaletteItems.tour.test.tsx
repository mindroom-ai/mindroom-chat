// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import i18next, { createInstance } from 'i18next';
import { Provider, createStore } from 'jotai';
import { createClient, MatrixEvent, Room, type IContent } from 'matrix-js-sdk';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter, Route, Routes, type Location } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeRecentThreadsAtom } from '../event-store/threads/recentThreads';
import {
  clearThreadSummarySharedState,
  forgetRedactedThreadSummaries,
  storeThreadSummaryInState,
} from '../event-store/threads/threadSummaryState';
import ar from '../i18n/locales/ar.json';
import de from '../i18n/locales/de.json';
import { putSession, removeSession } from '../matrix/session/sessions';
import {
  conversationBehindPanelAtom,
  conversationUnderThreadAtom,
} from '../navigation/conversationCover';
import { withRoomThreadExitTargetState } from '../routes/roomNavigateState';
import { tourAtom } from '../navigation/tourState';
import { settingsAtom } from '../preferences/settings';
import { deploymentThemesAtom, resolveDeploymentThemes } from '../theme/useTheme';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from '../threads/cross-room/crossRoomThreadIndex';
import { rememberResolveReturn, resolveReturnFrame } from '../threads/overview/resolveReturnVisit';
import type { PrepareResolveWrite } from '../threads/tags/useMutateThreadTags';
import { CommandPalette } from './CommandPalette';
import { CommandPaletteList } from './CommandPaletteList';
import { useCommandPaletteSource } from './commandPaletteItems';
import { commandPaletteSearchConfig, matchCommandPaletteSection } from './commandPaletteSearch';

const client = createClient({
  baseUrl: 'https://matrix.example.org',
  userId: '@alice:example.org',
});

const setResolved =
  vi.fn<(root: string, resolved: boolean, prepare?: PrepareResolveWrite) => Promise<void>>();

// What the source reads from the server, the route and the screen; the tour actions use none of it.
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../matrix/hooks/useMediaAuthentication', () => ({ useMediaAuthentication: () => false }));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({
    navigateRoom: vi.fn(),
    navigateSpace: vi.fn(),
    navigateRoomThread: vi.fn(),
  }),
}));
vi.mock('../threads/tags/useRoomThreadTags', () => ({
  useThreadResolution: () => ({ isResolved: false }),
  useToggleThreadResolution: () => ({ canToggle: true, setResolved }),
}));
vi.mock('../theme/useTheme', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../theme/useTheme')>()),
  useTheme: () => ({ kind: 'light' }),
}));
vi.mock('./useCommandPaletteCommands', () => ({
  useCommandPaletteCommands: () => ({
    actions: [],
    commands: [],
    pages: {
      theme: { title: '', items: [] },
      'message-layout': { title: '', items: [] },
      language: { title: '', items: [] },
    },
  }),
}));
vi.mock('./useCommandPalettePeople', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useCommandPalettePeople')>()),
  useStartDirectChat: () => vi.fn(),
}));

afterEach(cleanup);

const renderSource = (i18n = i18next, content?: IContent, location?: Partial<Location>) => {
  const store = createStore();
  if (content) {
    const room = new Room('!studio:example.org', client, client.getSafeUserId());
    const root = new MatrixEvent({ event_id: '$root', type: 'm.room.message', content });
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: '$root',
      threadRootEvent: root,
    })!;
    const snapshot = emptyCrossRoomThreadIndexSnapshot();
    snapshot.entries.set(entry.key, entry);
    store.set(crossRoomThreadIndexAtom, snapshot);
  }
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <MemoryRouter initialEntries={location ? [location] : ['/']}>
          {location ? (
            <Routes>
              <Route path="/home/:roomIdOrAlias" element={children} />
            </Routes>
          ) : (
            children
          )}
        </MemoryRouter>
      </I18nextProvider>
    </Provider>
  );
  const { result } = renderHook(() => useCommandPaletteSource(), { wrapper });
  return { store, ...result.current };
};

it.each(['full', 'overview', 'beside', 'covered'] as const)(
  'arms a resolve return only for the foreground destination (%s)',
  (mode) => {
    const room = new Room('!resolve:example.org', client, client.getSafeUserId());
    client.store.storeRoom(room);
    const exitPath = '/threads/';
    rememberResolveReturn({
      path: exitPath,
      openingKey: 'overview',
      room,
      root: '$root',
      id: '$root',
      scope: 'threads',
      show: vi.fn(),
    });
    try {
      const { store, actions } = renderSource(i18next, undefined, {
        pathname: `/home/${room.roomId}`,
        search: '?threadId=$root',
        state: withRoomThreadExitTargetState(undefined, {
          roomId: room.roomId,
          threadId: '$root',
          exitPath,
          ...(mode === 'overview' && { returnToOrigin: true }),
        }),
      });
      act(() => {
        store.set(conversationUnderThreadAtom, mode === 'full' || mode === 'covered');
        store.set(conversationBehindPanelAtom, mode === 'covered');
        actions.find(({ id }) => id === 'resolve-current-thread')?.onSelect?.();
      });
      expect(setResolved).toHaveBeenLastCalledWith('$root', true, expect.any(Function));
      expect(resolveReturnFrame()?.write).toBeUndefined();
      const acknowledge = setResolved.mock.lastCall?.[2]?.(() => true);
      expect(resolveReturnFrame()?.write?.written).toBe(acknowledge ? false : undefined);
      acknowledge?.(true);
      expect(resolveReturnFrame()?.write?.written).toBe(
        mode === 'full' || mode === 'overview' ? true : undefined
      );
    } finally {
      rememberResolveReturn(undefined);
      client.store.removeRoom(room.roomId);
      setResolved.mockClear();
    }
  }
);

describe('useCommandPaletteSource tour actions', () => {
  it.each([
    ['take-quick-tour', 'Take the quick tour', 'quick'],
    ['take-full-tour', 'Take the full tour', 'full'],
  ] as const)('lists %s as "%s", and choosing it opens the %s tour', (id, title, level) => {
    const { store, actions } = renderSource();
    const action = actions.find((item) => item.id === id);

    expect(action?.title).toBe(title);
    expect(store.get(tourAtom)).toBeUndefined();
    act(() => action?.onSelect?.());
    expect(store.get(tourAtom)).toEqual({ level });
  });
});

it('toggles the workspace through the quick action when the deployment uses full theming', () => {
  const { store, actions } = renderSource();
  act(() =>
    store.set(
      deploymentThemesAtom,
      resolveDeploymentThemes({ defaultApplyThemeToConversations: true })
    )
  );
  act(() => actions.find(({ id }) => id === 'toggle-theme')?.onSelect?.());
  const saved = store.get(settingsAtom);
  localStorage.removeItem('settings');
  expect(saved).toMatchObject({
    themeId: 'dark-theme',
    useSystemTheme: false,
    applyThemeToConversations: undefined,
    conversationAppearance: undefined,
  });
});

it('toggles neutral reading, not its opposite-kind workspace or deployment defaults', () => {
  const { store, actions } = renderSource();
  act(() =>
    store.set(
      deploymentThemesAtom,
      resolveDeploymentThemes({ defaultTheme: 'green', defaultConversationAppearance: 'light' })
    )
  );
  act(() => actions.find(({ id }) => id === 'toggle-theme')?.onSelect?.());
  const saved = store.get(settingsAtom);
  localStorage.removeItem('settings');
  expect(saved).toMatchObject({
    themeId: undefined,
    useSystemTheme: true,
    applyThemeToConversations: undefined,
    conversationAppearance: 'dark',
  });
});

it('matches and marks the localized thread title in the palette', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'de', resources: { de: { translation: de } } });
  const { threads: items } = renderSource(i18n, {
    msgtype: 'm.audio',
    body: 'recording.ogg',
    'org.matrix.msc3245.voice': {},
  });
  const title = 'Sprachnachricht';
  expect(
    matchCommandPaletteSection({ items, query: title, config: commandPaletteSearchConfig.threads })
  ).toMatchObject([{ item: { summaryText: title }, marks: { summaryText: [[0, title.length]] } }]);
});

it('keeps Arabic tool count isolates while revealing a control in thread prose', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'ar', resources: { ar: { translation: ar } } });
  const { threads: items } = renderSource(i18n, {
    msgtype: 'm.text',
    body: '🔧 `lookup` [1]\n\nItem\u202e.txt',
  });
  render(
    <CommandPaletteList
      id="palette"
      label="Results"
      sections={[{ id: 'threads', title: 'Threads', items }]}
      onHighlight={vi.fn()}
      onSelect={vi.fn()}
    />
  );
  const count = new Intl.NumberFormat('ar').format(1);
  expect(screen.getByRole('option').textContent).toContain(`🔧 ⁨${count}⁩ أداة · Item<U+202E>.txt`);
});

it('matches a title published after opening an ID-only encrypted visit', () => {
  const userId = client.getSafeUserId();
  const room = new Room('!history:example.org', client, userId);
  room.updateMyMembership('join');
  vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
  client.store.storeRoom(room);
  const { roomId } = room;
  const threadId = '$missing-root';
  const store = createStore();
  store.set(makeRecentThreadsAtom(userId), { type: 'BUMP', roomId, threadId });
  const { sessionId } = putSession({
    baseUrl: client.baseUrl,
    userId,
    deviceId: 'test-device',
    accessToken: 'test-token',
  });
  const Palette = () => (
    <CommandPalette
      initialTab="threads"
      requestClose={vi.fn()}
      source={useCommandPaletteSource()}
      useMessages={() => ({
        status: 'idle',
        items: [],
        encryptedRooms: true,
        openSearchPage: vi.fn(),
      })}
      usePeople={() => ({ status: 'idle', items: [] })}
    />
  );
  const scrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn();
  try {
    render(
      <Provider store={store}>
        <MemoryRouter>
          <Palette />
        </MemoryRouter>
      </Provider>
    );
    const option = () => screen.queryByRole('option');
    expect(option()?.textContent).toContain('Encrypted thread');

    const title = 'Recovering the observatory';
    const summary = { summaryText: title, eventId: '$title' };
    act(() => {
      storeThreadSummaryInState('another-session', roomId, threadId, summary);
    });
    expect(option()?.textContent).toContain('Encrypted thread');
    act(() => {
      storeThreadSummaryInState(sessionId, roomId, threadId, summary);
    });
    expect(option()?.textContent).toContain(title);

    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'no match' } });
    expect(option()).toBeNull();
    fireEvent.change(input, { target: { value: title } });
    expect(option()?.querySelector('mark')?.textContent).toBe(title);
    act(() => forgetRedactedThreadSummaries(sessionId, roomId, new Set(['$title'])));
    expect(option()).toBeNull();
  } finally {
    cleanup();
    Element.prototype.scrollIntoView = scrollIntoView;
    store.set(makeRecentThreadsAtom(userId), { type: 'REMOVE', roomId, threadId });
    client.store.removeRoom(roomId);
    removeSession(sessionId);
    clearThreadSummarySharedState();
  }
});
