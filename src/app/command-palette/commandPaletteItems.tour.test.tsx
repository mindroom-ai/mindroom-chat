// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tourAtom } from '../navigation/tourState';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from '../threads/cross-room/crossRoomThreadIndex';
import { CommandPaletteList } from './CommandPaletteList';
import { useCommandPaletteSource } from './commandPaletteItems';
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

const renderSource = (store = createStore()) => {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <MemoryRouter>{children}</MemoryRouter>
    </Provider>
  );
  const { result } = renderHook(() => useCommandPaletteSource(), { wrapper });
  return { store, ...result.current };
};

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

it('shows a title for formatting-only thread roots found by their hidden raw text', () => {
  const room = new Room('!studio:example.org', client, client.getSafeUserId());
  const root = new MatrixEvent({
    event_id: '$root',
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: '![](mxc://example.org/diagram)' },
  });
  const entry = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: root,
  })!;
  const snapshot = emptyCrossRoomThreadIndexSnapshot();
  snapshot.entries.set(entry.key, entry);
  const store = createStore();
  store.set(crossRoomThreadIndexAtom, snapshot);
  const { threads } = renderSource(store);
  const results = matchCommandPaletteSection({
    items: threads,
    query: 'diagram',
    config: commandPaletteSearchConfig.threads,
  });

  render(
    <CommandPaletteList
      id="palette"
      label="Results"
      sections={[{ id: 'threads', title: 'Threads', items: results.map(({ item }) => item) }]}
      onHighlight={vi.fn()}
      onSelect={vi.fn()}
    />
  );

  const row = screen.getByRole('option');
  expect(row.textContent).toContain('Thread started');
  expect(row.textContent).not.toContain('diagram');
});
