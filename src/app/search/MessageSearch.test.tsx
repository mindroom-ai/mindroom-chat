// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createClient, Room, type ISearchResponse, type ISearchResult } from 'matrix-js-sdk';
import { createRef } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { deferred } from '../threads/open/test-utils/deferred';
import { revealHomeRoomOptions } from '../routes/roomNavigateState';
import { MessageSearch } from './MessageSearch';

const viewport = vi.hoisted(() => ({ indices: [] as number[] }));
const navigateRoomThread = vi.hoisted(() => vi.fn());
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoom: vi.fn(), navigateRoomThread }),
}));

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

const submitOrbit = (term = 'orbit') => {
  const input = screen.getByRole('searchbox', { name: 'Search Messages' });
  fireEvent.change(input, { target: { value: term } });
  fireEvent.submit(input.closest('form')!);
};

afterEach(() => {
  cleanup();
  viewport.indices = [];
  navigateRoomThread.mockClear();
  vi.restoreAllMocks();
});

it('shows loading only for a submitted term, then shows an empty result', async () => {
  const { search, redraw } = mount();
  const request = deferred<ISearchResponse>();
  search.mockReturnValueOnce(request.promise);

  expect(screen.getByText(/Find helpful messages/)).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(search).not.toHaveBeenCalled();

  submitOrbit();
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

  submitOrbit();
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

it('shows a later page title at the first ranked position without losing ordinary results', async () => {
  const { roomIds, scroll, search } = mount();
  const roomId = roomIds[0]!;
  const hit = (id: string, body: string, ts: number, content: object = {}): ISearchResult => ({
    rank: 4 - ts,
    context: { events_before: [], events_after: [], profile_info: {} },
    result: {
      event_id: id,
      room_id: roomId,
      sender: USER,
      origin_server_ts: ts,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body, ...content },
    },
  });
  const title = {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$orbit-root' },
  };
  const first = response(
    [hit('$first', 'Orbit draft', 1, title), hit('$reply', 'Orbit ordinary', 2)],
    'next'
  );
  first.search_categories.room_events.count = 3;
  search
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(response([hit('$later', 'Orbit checklist', 3, title)]));
  Object.defineProperties(scroll, { clientHeight: { value: 400 }, scrollHeight: { value: 3200 } });
  submitOrbit();
  await screen.findByText(/draft/);
  expect(screen.getByRole('status').textContent).toMatch(/^3 results/);
  scroll.scrollTop = 2800;
  fireEvent.scroll(scroll);
  await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
  await screen.findByText(/checklist/);
  expect(screen.queryByText(/draft/)).toBeNull();
  expect(screen.getByRole('status').textContent).toMatch(/^2 results/);
  expect(
    screen
      .getAllByRole('button', { name: 'Open' })
      .map((button) => button.getAttribute('data-event-id'))
  ).toEqual(['$first', '$reply']);
});

it('renders and opens a matching ordinary revision independently of a root title', async () => {
  const {
    roomIds: [roomId],
    search,
  } = mount();
  const hit = (eventId: string, body: string, ts: number): ISearchResult => ({
    rank: 4 - ts,
    context: { events_before: [], events_after: [], profile_info: {} },
    result: {
      event_id: eventId,
      room_id: roomId!,
      sender: USER,
      origin_server_ts: ts,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body },
    },
  });
  const notice = hit('$notice', 'New harbor draft', 1);
  const titleContent = {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
  };
  Object.assign(notice.result.content, titleContent);
  const edit = hit('$edit', '* New harbor checklist', 2).result;
  Object.assign(edit.content, {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$notice' },
    'm.new_content': { msgtype: 'm.text', body: 'New harbor checklist' },
  });
  notice.result.unsigned = { 'm.relations': { 'm.replace': edit } };
  const root = hit('$root', 'New harbor context', 0);
  const bundled = hit('$independent', 'Budget approved', 3).result;
  Object.assign(bundled.content, titleContent);
  root.result.unsigned = { 'm.relations': { 'm.thread': { 'io.mindroom.title': bundled } } };
  search.mockResolvedValueOnce(response([notice, root]));
  submitOrbit('"new harbor"');
  await screen.findByText(/context/);
  expect(screen.getByRole('status').textContent).toMatch(/^2 results/);
  expect(screen.getByText(/checklist/)).toBeTruthy();
  expect(screen.queryByText(/Budget approved/)).toBeNull();
  const buttons = screen.getAllByRole('button', { name: 'Open' });
  expect(buttons.map((button) => button.getAttribute('data-event-id'))).toEqual([
    '$notice',
    '$root',
  ]);
  fireEvent.click(buttons[0]!);
  expect(navigateRoomThread).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$root',
    '$notice',
    revealHomeRoomOptions
  );
});

it.each([
  ['title', 'roadmaps', true],
  ['title', '"roadmaps"', false],
  ['withdrawn', 'roadmaps', false],
  ['ordinary', 'roadmaps', false],
] as const)('rechecks a cold %s edit for %s', async (kind, query, shown) => {
  const {
    roomIds: [roomId],
    search,
  } = mount();
  const original = {
    event_id: '$notice',
    room_id: roomId!,
    sender: USER,
    origin_server_ts: 1,
    type: 'm.room.message',
  };
  const title = {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
  };
  const replacement = {
    ...(kind === 'title' ? title : { msgtype: 'm.text' }),
    body: 'Roadmap approved',
  };
  search.mockResolvedValueOnce(
    response([
      {
        rank: 1,
        context: { events_before: [], events_after: [], profile_info: {} },
        result: {
          ...original,
          content: {
            ...(kind === 'ordinary' ? { msgtype: 'm.text' } : title),
            body: 'Roadmaps draft',
          },
          unsigned: {
            'm.relations': {
              'm.replace': {
                ...original,
                event_id: '$edit',
                origin_server_ts: 2,
                content: {
                  msgtype: replacement.msgtype,
                  body: '* Roadmap approved',
                  'm.new_content': replacement,
                  'm.relates_to': { rel_type: 'm.replace', event_id: '$notice' },
                },
              },
            },
          },
        },
      },
    ])
  );

  submitOrbit(query);
  if (!shown) {
    expect(await screen.findByText(/No results found/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    return;
  }
  const open = await screen.findByRole('button', { name: 'Open' });
  expect(screen.getByText('Roadmap approved')).toBeTruthy();
  fireEvent.click(open);
  expect(navigateRoomThread).toHaveBeenCalledExactlyOnceWith(
    roomId,
    '$root',
    undefined,
    revealHomeRoomOptions
  );
});
