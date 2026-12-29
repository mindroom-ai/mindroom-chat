// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createClient, Room, type ISearchResponse, type ISearchResult } from 'matrix-js-sdk';
import { createRef } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import {
  captureCacheStoreWriteLease,
  recordAllThreadsRemovals,
} from '../event-store/cache/eventRepository';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { deferred } from '../threads/open/test-utils/deferred';
import { MessageSearch } from './MessageSearch';

const viewport = vi.hoisted(() => ({ indices: [] as number[] }));

// JSDOM has no layout, so feed the consumer the virtual rows a measurement would produce.
vi.mock('@tanstack/react-virtual', async (original) => ({
  ...(await original<typeof import('@tanstack/react-virtual')>()),
  useVirtualizer: () => ({
    getVirtualItems: () =>
      viewport.indices.map((index) => ({ index, key: index, start: index * 120 })),
    getTotalSize: () => 3200,
    measureElement: () => undefined,
    options: { scrollMargin: 0 },
  }),
}));
vi.mock('folds', async (original) => ({
  ...(await original<typeof import('folds')>()),
  Spinner: () => <span role="progressbar" />,
}));

vi.mock('../matrix/session/useSessionStore', async (original) => ({
  ...(await original<typeof import('../matrix/session/useSessionStore')>()),
  useActiveSession: () => ({ sessionId: 'message-search-test' }),
}));

const USER = '@alice:example.org';
const response = (results: ISearchResult[] = [], next?: string): ISearchResponse => ({
  search_categories: {
    room_events: { count: results.length, highlights: ['orbit'], results, next_batch: next },
  },
});

const mount = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
  const rooms = ['Kitchen', 'Launch'].map((name) => {
    const room = new Room(`!${name.toLowerCase()}:example.org`, mx, USER);
    room.name = name;
    vi.spyOn(room, 'membersLoaded').mockReturnValue(true);
    mx.store.storeRoom(room);
    return room;
  });
  const roomIds = rooms.map(({ roomId }) => roomId);
  const search = vi.spyOn(mx, 'search').mockResolvedValue(response());
  const query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const scrollRef = createRef<HTMLDivElement>();
  const view = () => (
    <MemoryRouter initialEntries={['/home/search']}>
      <QueryClientProvider client={query}>
        <ClientConfigProvider value={{}}>
          <MatrixClientProvider value={mx}>
            <div ref={scrollRef}>
              <MessageSearch defaultRooms={roomIds} scopeName="Home" scrollRef={scrollRef} />
            </div>
          </MatrixClientProvider>
        </ClientConfigProvider>
      </QueryClientProvider>
    </MemoryRouter>
  );
  const { container, rerender } = render(view());
  return { container, roomIds, scroll: scrollRef.current!, search, redraw: () => rerender(view()) };
};

const submit = (term = 'orbit') => {
  const input = screen.getByRole('searchbox', { name: 'Search Messages' });
  fireEvent.change(input, { target: { value: term } });
  fireEvent.submit(input.closest('form')!);
};

afterEach(() => {
  cleanup();
  viewport.indices = [];
  vi.restoreAllMocks();
});

it('shows loading only for a submitted term, then shows an empty result', async () => {
  const { search, redraw } = mount();
  const request = deferred<ISearchResponse>();
  search.mockReturnValueOnce(request.promise);

  expect(screen.getByText(/Find helpful messages/)).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(search).not.toHaveBeenCalled();

  submit();
  expect(screen.getByRole('progressbar')).toBeTruthy();
  expect(screen.queryByText(/No results found/)).toBeNull();

  // A virtual item left over from measurement is not a search result.
  viewport.indices = [0];
  redraw();
  expect(screen.getByRole('progressbar')).toBeTruthy();
  viewport.indices = [];

  await act(async () => request.resolve(response()));
  expect(await screen.findByText('No results found for “orbit”')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('keeps 24 fallback rows including headers after a page error and replaces them when measured', async () => {
  const { container, roomIds, scroll, search, redraw } = mount();
  const ids = Array.from({ length: 26 }, (_, i) => `$hit-${i}`);
  const results = ids.map((id, i): ISearchResult => ({
    rank: 1,
    context: { events_before: [], events_after: [], profile_info: {} },
    result: {
      event_id: id,
      room_id: roomIds[i < 12 ? 0 : 1]!,
      sender: USER,
      origin_server_ts: i + 1,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: `orbit ${i}` },
    },
  }));
  search
    .mockResolvedValueOnce(response(results, 'next'))
    .mockRejectedValueOnce(new Error('offline'));
  Object.defineProperties(scroll, { clientHeight: { value: 400 }, scrollHeight: { value: 3200 } });
  const rows = () =>
    Array.from(
      container.querySelectorAll<HTMLElement>('h2, [data-event-id]'),
      (row) => row.dataset.eventId ?? row.textContent
    );
  const fallback = ['Kitchen', ...ids.slice(0, 12), 'Launch', ...ids.slice(12, 22)];

  submit();
  await screen.findByRole('heading', { name: 'Launch' });
  expect(rows()).toEqual(fallback);

  viewport.indices = [0, 1];
  redraw();
  expect(rows()).toEqual(['Kitchen', ids[0]]);
  expect(container.querySelectorAll('[data-index]')).toHaveLength(2);

  viewport.indices = [];
  redraw();
  scroll.scrollTop = 2800;
  fireEvent.scroll(scroll);
  expect((await screen.findByRole('alert')).textContent).toBe('Search failed. Try again.');
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  expect(rows()).toEqual(fallback);

  viewport.indices = [0, 1];
  redraw();
  expect(rows()).toEqual(['Kitchen', ids[0]]);
});

it.each(['notice', 'edit', 'root', 'fallback'] as const)(
  'withdraws a detached title after cache removal of its %s',
  async (kind) => {
    const { roomIds, search } = mount();
    const roomId = roomIds[0]!;
    const rootId = `$root-${kind}`;
    const title = (id: string, body: string, ts: number): ISearchResult => ({
      rank: ts,
      context: { events_before: [], events_after: [], profile_info: {} },
      result: {
        event_id: id,
        room_id: roomId,
        sender: USER,
        origin_server_ts: ts,
        type: 'm.room.message',
        content: {
          msgtype: 'm.notice',
          body,
          'io.mindroom.thread_summary': { version: 1, summary: body },
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
      },
    });
    const old = title(`$old-${kind}`, 'Orbit plan', 1);
    const last = title(`$notice-${kind}`, 'Orbit checklist', 2);
    const editId = `$edit-${kind}`;
    if (kind === 'edit') {
      last.result.unsigned = {
        'm.relations': {
          'm.replace': {
            event_id: editId,
            sender: USER,
            origin_server_ts: 3,
            content: { 'm.new_content': title(editId, 'Orbit updated', 3).result.content },
          },
        },
      };
    }
    if (kind === 'fallback') {
      // The text still matches, but a summary with unsupported metadata cannot be selected.
      last.result.content['io.mindroom.thread_summary'] = {
        version: 1,
        generated_at: '+010000-01-01',
      };
    }
    const freshText = kind === 'edit' ? 'updated' : 'checklist';
    search.mockResolvedValueOnce(response(kind === 'fallback' ? [last] : [last, old]));
    submit();
    expect(await screen.findByText(freshText, { exact: false })).toBeTruthy();

    const removed = kind === 'root' ? rootId : kind === 'edit' ? editId : last.result.event_id;
    act(() =>
      recordAllThreadsRemovals(
        captureCacheStoreWriteLease('message-search-test', roomId),
        new Set([removed])
      )
    );
    expect(screen.queryByText(freshText, { exact: false })).toBeNull();
    if (kind === 'root' || kind === 'fallback')
      expect(screen.getByText(/No results found/)).toBeTruthy();
    else expect(screen.getByText('plan', { exact: false })).toBeTruthy();
    expect(search).toHaveBeenCalledTimes(1);
  }
);
