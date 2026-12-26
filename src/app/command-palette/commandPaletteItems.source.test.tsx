// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { parseRecallQuery } from '../search/recallIndex';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import i18next, { createInstance } from 'i18next';
import { Provider, createStore } from 'jotai';
import { createClient, MatrixEvent, Room, type IContent } from 'matrix-js-sdk';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeRecentThreadsAtom } from '../event-store/threads/recentThreads';
import {
  clearThreadSummarySharedState,
  forgetRedactedThreadSummaries,
  storeThreadSummaryInState,
} from '../event-store/threads/threadSummaryState';
import ar from '../i18n/locales/ar.json';
import de from '../i18n/locales/de.json';
import ja from '../i18n/locales/ja.json';
import zh from '../i18n/locales/zh.json';
import zhTW from '../i18n/locales/zh-TW.json';
import arAdditions from '../i18n/locales/additions/ar.json';
import deAdditions from '../i18n/locales/additions/de.json';
import jaAdditions from '../i18n/locales/additions/ja.json';
import zhAdditions from '../i18n/locales/additions/zh.json';
import zhTWAdditions from '../i18n/locales/additions/zh-TW.json';
import { mergeLocaleTrees } from '../i18n/englishResources';
import { putSession, removeSession } from '../matrix/session/sessions';
import { archivedRoomsAtom } from '../matrix/state/archivedRooms';
import { replacedRoomsAtom } from '../matrix/state/replacedRooms';
import { allRoomsAtom, isJoined } from '../matrix/state/roomList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { tourAtom } from '../navigation/tourState';
import { settingsAtom } from '../preferences/settings';
import { getSpaceLobbyPath, getSpaceThreadsPath, getThreadsPath } from '../routes/pathUtils';
import { deploymentThemesAtom, resolveDeploymentThemes } from '../theme/useTheme';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from '../threads/cross-room/crossRoomThreadIndex';
import { CommandPalette } from './CommandPalette';
import { CommandPaletteList } from './CommandPaletteList';
import { useCommandPaletteSource } from './commandPaletteItems';
import { getCommandPaletteLocalSections } from './commandPaletteResults';
import { commandPaletteSearchConfig, matchCommandPaletteSection } from './commandPaletteSearch';

const client = createClient({
  baseUrl: 'https://matrix.example.org',
  userId: '@alice:example.org',
});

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
  useToggleThreadResolution: () => ({ canToggle: false, setResolved: vi.fn() }),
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

function RoutedDestinations({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  return (
    <DestinationTestProvider navigate={(path) => void navigate(path)}>
      {children}
    </DestinationTestProvider>
  );
}

const renderSource = (
  i18n = i18next,
  content?: IContent,
  { store = createStore(), initialPath = '/' } = {}
) => {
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
        <MemoryRouter initialEntries={[initialPath]}>
          <RoutedDestinations>{children}</RoutedDestinations>
        </MemoryRouter>
      </I18nextProvider>
    </Provider>
  );
  const { result } = renderHook(
    () => ({ source: useCommandPaletteSource(), path: useLocation().pathname }),
    { wrapper }
  );
  return { store, ...result.current.source, getPath: () => result.current.path };
};

it.each(['all', 'actions'] as const)(
  'opens the global list from the localized label in %s',
  async (tab) => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'de',
      resources: { de: { translation: mergeLocaleTrees(de, deAdditions) } },
    });
    const source = renderSource(i18n, { msgtype: 'm.text', body: 'Alle Threads' });
    if (tab === 'all') {
      const [partial] = getCommandPaletteLocalSections({
        source,
        tab,
        query: parseRecallQuery('Alle'),
      });
      expect(partial?.items[0]).toMatchObject({ kind: 'thread', summaryText: 'Alle Threads' });
    }
    const [first] = getCommandPaletteLocalSections({
      source,
      tab,
      query: parseRecallQuery('Alle Threads'),
    });
    const item = first?.items[0];
    expect(item).toMatchObject({ kind: 'action', title: 'Alle Threads' });
    act(() => item?.onSelect?.());
    expect(source.getPath()).toBe(getThreadsPath());
  }
);

const makeSpace = (id: string, name: string, alias?: string) => {
  const room = new Room(`!${id}:example.org`, client, client.getSafeUserId());
  room.updateMyMembership(id === 'invited' ? 'invite' : 'join');
  room.name = name;
  vi.spyOn(room, 'isSpaceRoom').mockReturnValue(true);
  if (alias) vi.spyOn(room, 'getCanonicalAlias').mockReturnValue(alias);
  client.store.storeRoom(room);
  return room;
};

const scopedCommandLocales = {
  ar: [ar, arAdditions],
  ja: [ja, jaAdditions],
  zh: [zh, zhAdditions],
  'zh-TW': [zhTW, zhTWAdditions],
} as const;

it.each([
  ['en', 'threads Product Design', getSpaceThreadsPath],
  ['en', 'Product Design threads', getSpaceThreadsPath],
  ['en', 'All threads in Product Design', getSpaceThreadsPath],
  ['en', 'overview Product Design', getSpaceLobbyPath],
  ['ar', 'كل سلاسل الرسائل في Product Design', getSpaceThreadsPath],
  ['ar', 'نظرة عامة على Product Design', getSpaceLobbyPath],
  ['ja', '製品設計 のすべてのスレッド', getSpaceThreadsPath, '製品設計'],
  ['ja', '製品設計 の概要', getSpaceLobbyPath, '製品設計'],
  ['zh', '产品设计 中的所有话题', getSpaceThreadsPath, '产品设计'],
  ['zh', '产品设计 的概览', getSpaceLobbyPath, '产品设计'],
  ['zh-TW', 'Product Design 中的所有討論串', getSpaceThreadsPath],
  ['zh-TW', 'Product Design 的概覽', getSpaceLobbyPath],
] as const)(
  'opens the exact named space in %s for "%s" ahead of the longer current name',
  async (language, label, path, spaceName?: string) => {
    const i18n = language === 'en' ? i18next : createInstance();
    if (language !== 'en') {
      const [base, additions] = scopedCommandLocales[language];
      await i18n.init({
        lng: language,
        resources: { [language]: { translation: mergeLocaleTrees(base, additions) } },
      });
    }
    const name = spaceName ?? 'Product Design';
    const current = makeSpace('a-ops', `${name} Ops`);
    const exact = makeSpace('z-design', name);
    const roomIds = [current.roomId, exact.roomId];
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: roomIds });
    try {
      const source = renderSource(i18n, undefined, {
        store,
        initialPath: getSpaceLobbyPath(current.roomId),
      });
      const firstMatch = (text: string) =>
        getCommandPaletteLocalSections({ source, tab: 'all', query: parseRecallQuery(text) })[0]
          ?.items[0];
      const searchText =
        language === 'en' || language === 'ar' ? label : label.replace(`${name} `, name);
      const item = firstMatch(searchText);
      act(() => item?.onSelect?.());
      expect(source.getPath()).toBe(path(exact.roomId));
      if (language === 'ar') {
        const title = searchText.replace('Product Design', '\u2068Product Design\u2069');
        expect(item).toMatchObject({ kind: 'action', title });
        expect(firstMatch(title)).toBe(item);
      } else if (language !== 'en') {
        expect(item).toMatchObject({ kind: 'action', title: label });
        expect(firstMatch(label)).toBe(item);
      }
    } finally {
      cleanup();
      roomIds.forEach((roomId) => client.store.removeRoom(roomId));
    }
  }
);

it('finds named space list and overview shortcuts without replacing ordinary space results', () => {
  const alias = '#cedar-lab:example.org';
  const parent = makeSpace('a-parent', 'Cedar Lab');
  const subspace = makeSpace('z-subspace', 'Cedar Lab', alias);
  const archived = makeSpace('archived', 'Dormant');
  const replaced = makeSpace('replaced', 'Obsolete');
  const invited = makeSpace('invited', 'Unjoined');
  const spaces = [parent, subspace, archived, replaced, invited];
  const store = createStore();
  store.set(allRoomsAtom, {
    type: 'INITIALIZE',
    rooms: spaces.filter(isJoined).map((room) => room.roomId),
  });
  store.set(archivedRoomsAtom, new Set([archived.roomId]));
  store.set(replacedRoomsAtom, new Set([replaced.roomId]));
  store.set(roomToParentsAtom, {
    type: 'INITIALIZE',
    roomToParents: new Map([[subspace.roomId, new Set([parent.roomId])]]),
  });
  try {
    const source = renderSource(
      i18next,
      { msgtype: 'm.text', body: 'Finding all threads' },
      {
        store,
        initialPath: getSpaceLobbyPath(subspace.roomId),
      }
    );
    const search = (searchText: string, tab: 'all' | 'actions' = 'all') =>
      getCommandPaletteLocalSections({ source, tab, query: parseRecallQuery(searchText) }).flatMap(
        ({ items }) => items
      );
    for (const query of ['threads Cedar Lab', 'Cedar Lab threads', 'All threads in Cedar Lab']) {
      const [first, second] = search(query);
      expect(first).toMatchObject({ kind: 'action', title: 'All threads in Cedar Lab' });
      act(() => first?.onSelect?.());
      expect(source.getPath()).toBe(getSpaceThreadsPath(alias));
      act(() => second?.onSelect?.());
      expect(source.getPath()).toBe(getSpaceThreadsPath(parent.roomId));
    }
    const [overview] = search('overview Cedar Lab');
    expect(overview).toMatchObject({ kind: 'action', title: 'Overview of Cedar Lab' });
    act(() => overview?.onSelect?.());
    expect(source.getPath()).toBe(getSpaceLobbyPath(alias));
    expect(search('All threads')[0]).toMatchObject({ kind: 'action', title: 'All threads' });
    expect(search('Cedar Lab').map(({ kind }) => kind)).toEqual(['space', 'space']);
    expect(search('saved', 'actions')[0]?.id).toBe('go-saved');
    expect(search('in', 'actions').map(({ id }) => id)).not.toContain(
      `space-threads:${subspace.roomId}`
    );
    expect(search('', 'actions')).not.toContainEqual(
      expect.objectContaining({ title: 'All threads in Cedar Lab' })
    );
    expect(search('', 'actions')).not.toContainEqual(
      expect.objectContaining({ title: 'Overview of Cedar Lab' })
    );
    for (const name of ['Dormant', 'Obsolete', 'Unjoined']) {
      expect(search(`threads ${name}`, 'actions')).toEqual([]);
      expect(search(`overview ${name}`, 'actions')).toEqual([]);
    }
  } finally {
    cleanup();
    spaces.forEach(({ roomId }) => client.store.removeRoom(roomId));
  }
});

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
