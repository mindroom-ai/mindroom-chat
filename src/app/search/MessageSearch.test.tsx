// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  Room,
  SearchOrderBy,
  type ISearchResponse,
  type ISearchResult,
} from 'matrix-js-sdk';
import { createRef } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import {
  captureCacheStoreWriteLease,
  recordAllThreadsRemovals,
} from '../event-store/cache/eventRepository';
import { storeThreadSummaryInState } from '../event-store/threads/threadSummaryState';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { keepSyncedEdits } from '../matrix/client/syncedEdits';
import { deferred } from '../threads/open/test-utils/deferred';
import { MessageSearch } from './MessageSearch';

const openRoom = vi.hoisted(() => ({ room: vi.fn(), thread: vi.fn() }));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoom: openRoom.room, navigateRoomThread: openRoom.thread }),
}));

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
  useActiveSession: () => ({ sessionId: SESSION }),
}));

const USER = '@alice:example.org';
const SESSION = 'message-search-test';
const response = (results: ISearchResult[] = [], next?: string): ISearchResponse => ({
  search_categories: {
    room_events: { count: results.length, highlights: ['orbit'], results, next_batch: next },
  },
});

const hit = (
  id: string,
  roomId: string,
  body: string,
  ts: number,
  extra?: object
): ISearchResult => ({
  rank: 1,
  context: { events_before: [], events_after: [], profile_info: {} },
  result: {
    event_id: id,
    room_id: roomId,
    sender: USER,
    origin_server_ts: ts,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body, ...extra },
  },
});

const mount = (seed?: (query: QueryClient, roomIds: string[]) => void) => {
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
  const fetchRoomEvent = vi
    .spyOn(mx, 'fetchRoomEvent')
    .mockRejectedValue(new Error('Unexpected event fetch'));
  const query = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  seed?.(query, roomIds);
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
  const { container, rerender, unmount } = render(view());
  return {
    container,
    fetchRoomEvent,
    rooms,
    roomIds,
    scroll: scrollRef.current!,
    search,
    redraw: () => rerender(view()),
    unmount,
  };
};

const submit = (term = 'orbit') => {
  const input = screen.getByRole('searchbox', { name: 'Search Messages' });
  fireEvent.change(input, { target: { value: term } });
  fireEvent.submit(input.closest('form')!);
};

afterEach(() => {
  cleanup();
  openRoom.room.mockClear();
  openRoom.thread.mockClear();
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

it('does not read a legacy grouped page from the warm scoped search cache', async () => {
  const { search, roomIds } = mount((query, rooms) => {
    const key = ['mindroom-message-search', USER, 'orbit', SearchOrderBy.Recent, rooms, undefined];
    query.setQueryData(key, {
      pages: [{ highlights: [], groups: [], hidden: 0 }],
      pageParams: [undefined],
    });
  });
  search.mockResolvedValueOnce(response([hit('$fresh-page', roomIds[0]!, 'Fresh orbit', 1)]));
  submit();
  const open = await screen.findByRole('button', { name: 'Open' });
  expect(open.getAttribute('data-event-id')).toBe('$fresh-page');
  expect(search).toHaveBeenCalledOnce();
});

it('keeps 24 fallback rows including headers after a page error and replaces them when measured', async () => {
  const { container, roomIds, scroll, search, redraw } = mount();
  const ids = Array.from({ length: 26 }, (_, i) => `$hit-${i}`);
  const results = ids.map((id, i) => hit(id, roomIds[i < 12 ? 0 : 1]!, `orbit ${i}`, i + 1));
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

it.each(['withdrawn', 'foreign notice', 'redacted edit', 'newer title edit'] as const)(
  'rechecks a shown title against a withdrawal on the next page (%s)',
  async (kind) => {
    const { roomIds, scroll, search, fetchRoomEvent } = mount();
    const roomId = roomIds[0]!;
    const rootId = `$paged-bundle-${kind}`;
    const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
    const notice = hit('$paged-notice', roomId, 'Orbit draft', 1, {
      msgtype: 'm.notice',
      'io.mindroom.thread_summary': true,
      ...relation,
    });
    const editId = `$paged-withdrawal-${kind}`;
    const edit = (id: string, ts: number, content: object) =>
      hit(id, roomId, '* Edited', ts, {
        'm.new_content': content,
        'm.relates_to': { rel_type: 'm.replace', event_id: notice.result.event_id },
      }).result;
    const withdrawal = edit(editId, 3, { msgtype: 'm.text', body: 'Budget approved' });
    if (kind === 'foreign notice') withdrawal.sender = '@bob:example.org';
    const root = hit(rootId, roomId, 'Orbit context on page two', 0);
    root.result.unsigned = {
      'm.relations': {
        'm.thread': {
          'io.mindroom.title': {
            ...notice.result,
            sender: withdrawal.sender,
            unsigned: { 'm.relations': { 'm.replace': withdrawal } },
          },
        },
      },
    };
    if (kind === 'newer title edit')
      notice.result.unsigned = {
        'm.relations': {
          'm.replace': edit('$paged-newer', 4, {
            ...notice.result.content,
            body: 'Orbit restored',
          }),
        },
      };
    const reply = hit('$paged-reply', roomId, 'Orbit reply checklist', 2, relation);
    search.mockResolvedValueOnce(response([notice, reply], 'next'));
    search.mockResolvedValueOnce(response([root]));
    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 3200 },
    });
    submit('"orbit"');
    const options = () => screen.getAllByRole('button', { name: 'Open' });
    const rowFor = (id: string) => options().find((option) => option.dataset.eventId === id);
    await screen.findByText('reply checklist', { exact: false });
    expect(rowFor(notice.result.event_id)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/^2 results/);
    if (kind === 'redacted edit')
      act(() =>
        recordAllThreadsRemovals(captureCacheStoreWriteLease(SESSION, roomId), new Set([editId]))
      );
    scroll.scrollTop = 2800;
    fireEvent.scroll(scroll);
    await screen.findByText('context on page two', { exact: false });
    expect(!!rowFor(notice.result.event_id)).toBe(kind !== 'withdrawn');
    expect(screen.getByRole('status').textContent).toMatch(
      kind === 'withdrawn' ? /^2 results/ : /^3 results/
    );
    fireEvent.click(rowFor(reply.result.event_id)!);
    expect(openRoom.thread).toHaveBeenCalledExactlyOnceWith(
      roomId,
      rootId,
      reply.result.event_id,
      expect.anything()
    );
    expect(search).toHaveBeenCalledTimes(2);
    expect(fetchRoomEvent).not.toHaveBeenCalled();
  }
);

it.each(['notice', 'edit', 'root', 'fallback'] as const)(
  'withdraws a detached title after cache removal of its %s',
  async (kind) => {
    const { roomIds, search } = mount();
    const roomId = roomIds[0]!;
    const rootId = `$root-${kind}`;
    const title = (id: string, body: string, ts: number) =>
      hit(id, roomId, body, ts, {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary':
          kind === 'fallback' ? { version: 1, generated_at: '+010000-01-01' } : true,
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      });
    const last = title(`$notice-${kind}`, kind === 'edit' ? 'Orbit plan' : 'Orbit checklist', 2);
    if (kind === 'edit')
      last.result.unsigned = {
        'm.relations': {
          'm.replace': {
            event_id: '$edit',
            sender: USER,
            origin_server_ts: 3,
            content: { 'm.new_content': title('$edit', 'Orbit updated', 3).result.content },
          },
        },
      };
    const freshText = kind === 'edit' ? 'updated' : 'checklist';
    search.mockResolvedValueOnce(
      response(kind === 'notice' ? [last, title(`$old-${kind}`, 'Orbit plan', 1)] : [last])
    );
    submit();
    expect(await screen.findByText(freshText, { exact: false })).toBeTruthy();

    const removed = kind === 'root' ? rootId : kind === 'edit' ? '$edit' : last.result.event_id;
    act(() =>
      recordAllThreadsRemovals(captureCacheStoreWriteLease(SESSION, roomId), new Set([removed]))
    );
    expect(screen.queryByText(freshText, { exact: false })).toBeNull();
    if (kind === 'root' || kind === 'fallback')
      expect(screen.getByText(/No results found/)).toBeTruthy();
    else {
      expect(screen.getByText('plan', { exact: false })).toBeTruthy();
      const id = kind === 'edit' ? '$notice-edit' : '$old-notice';
      expect(screen.getByRole('button', { name: 'Open' }).getAttribute('data-event-id')).toBe(id);
    }
    expect(search).toHaveBeenCalledTimes(1);
  }
);

it.each(['direct', 'only in root bundle'] as const)(
  'withdraws a displayed detached title on sync without disturbing ordinary matches (%s)',
  async (kind) => {
    const { rooms, search, fetchRoomEvent } = mount();
    const room = rooms[0]!;
    const { roomId } = room;
    const root = `$retained-sync-root-${kind}`;
    const bundled = kind === 'only in root bundle';
    const relation = { rel_type: 'm.thread', event_id: root };
    const notice = hit('$retained-sync-title', roomId, 'Purple lantern draft', 2, {
      msgtype: 'm.notice',
      'io.mindroom.thread_summary': true,
      'm.relates_to': relation,
    });
    const reply = hit('$retained-sync-reply', roomId, 'Purple lantern checklist', 1, {
      'm.relates_to': relation,
    });
    const edit = hit('$retained-sync-edit', roomId, '* Budget approved', 3, {
      'm.new_content': { ...notice.result.content, body: 'Budget approved' },
      'm.relates_to': { rel_type: 'm.replace', event_id: notice.result.event_id },
    });
    const before = hit(
      '$earlier-bundled-title',
      roomId,
      'Purple lantern plan',
      1,
      notice.result.content
    );
    before.result.content.body = 'Purple lantern plan';
    const rootHit = hit(root, roomId, 'Purple lantern exhibit', 1);
    rootHit.result.unsigned = {
      'm.relations': { 'm.thread': { 'io.mindroom.title': notice.result } },
    };
    const stop = keepSyncedEdits(room.client);
    try {
      search.mockResolvedValueOnce(response(bundled ? [before, rootHit, reply] : [notice, reply]));
      submit('"purple lantern"');
      expect(await screen.findAllByRole('button', { name: 'Open' })).toHaveLength(bundled ? 3 : 2);
      expect(screen.getByRole('status').textContent).toContain(bundled ? '3 results' : '2 results');
      expect(screen.getByRole('group', { name: 'AI thread summary' }).textContent).toContain(
        'Purple lantern draft'
      );
      expect(room.findEventById(notice.result.event_id)).toBeUndefined();

      act(() => {
        room.client.emit(ClientEvent.Event, new MatrixEvent(edit.result));
      });

      expect(screen.queryByRole('group', { name: 'AI thread summary' })).toBeNull();
      expect(screen.getByRole('status').textContent).toContain(bundled ? '2 results' : '1 result');
      const opens = screen.getAllByRole('button', { name: 'Open' });
      const open = opens.find(
        (row) => row.getAttribute('data-event-id') === reply.result.event_id
      )!;
      expect(open.closest('article')?.textContent).toContain('Purple lantern checklist');
      fireEvent.click(open);
      expect(openRoom.thread).toHaveBeenCalledExactlyOnceWith(
        roomId,
        root,
        reply.result.event_id,
        expect.anything()
      );
      if (bundled) {
        const openRoot = opens.find((row) => row.getAttribute('data-event-id') === root)!;
        expect(openRoot.closest('article')?.textContent).toContain('Purple lantern exhibit');
        fireEvent.click(openRoot);
        expect(openRoom.thread).toHaveBeenLastCalledWith(roomId, root, root, expect.anything());
      }
      expect(search).toHaveBeenCalledOnce();
      expect(fetchRoomEvent).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  }
);

it.each([
  'superseded',
  'newest',
  'wrong-sender',
  'unknown',
  'removed-edit',
  'removed-original',
  'resurrection',
  'cold-pair',
  'cold-duplicate',
  'cold-edited-away',
  'cold-newest',
])('places a standalone title edit before matching (%s)', async (kind) => {
  const { rooms, search, fetchRoomEvent } = mount();
  const room = rooms[0]!;
  const root = `$blue-root-${kind}`;
  const notice = (text: string) => ({
    msgtype: 'm.notice',
    body: text,
    'io.mindroom.thread_summary': { version: 1, summary: text },
    'm.relates_to': { rel_type: 'm.thread', event_id: root },
  });
  const original = hit(`$blue-plan-${kind}`, room.roomId, 'Blue plan', 1, notice('Blue plan'));
  const cold = kind.startsWith('cold');
  let loaded = ['superseded', 'newest', 'wrong-sender', 'removed-original'].includes(kind);
  vi.spyOn(room, 'findEventById').mockImplementation((id) =>
    loaded && id === original.result.event_id ? new MatrixEvent(original.result) : undefined
  );
  const title =
    kind === 'wrong-sender'
      ? 'Walrus updated'
      : kind === 'cold-edited-away'
        ? 'Budget approved'
        : 'Blue spark';
  const edit = hit(
    `$blue-edit-${kind}`,
    room.roomId,
    `* ${title}`,
    ['superseded', 'cold-pair', 'cold-duplicate', 'resurrection'].includes(kind) ? 2 : 4,
    {
      'm.new_content': notice(title),
      'm.relates_to': { rel_type: 'm.replace', event_id: original.result.event_id },
    }
  );
  if (kind === 'wrong-sender') edit.result.sender = '@bob:example.org';
  const later = hit(`$blue-glass-${kind}`, room.roomId, 'Blue glass', 3, notice('Blue glass'));
  const publishLater = () =>
    storeThreadSummaryInState(SESSION, room.roomId, root, {
      eventId: later.result.event_id,
      eventTs: 3,
      summaryText: 'Blue glass',
    });
  if (!cold && kind !== 'resurrection') publishLater();
  search.mockResolvedValueOnce(
    response(
      kind === 'cold-edited-away' ? [original, edit] : cold ? [original, edit, later] : [edit]
    )
  );
  submit(
    kind === 'cold-duplicate' || kind === 'cold-edited-away' ? 'blue' : `"${title.toLowerCase()}"`
  );
  if (kind === 'resurrection') {
    const oldOpen = await screen.findByRole('button', { name: 'Open' });
    expect(oldOpen.getAttribute('data-thread-root-id')).toBeNull();
    expect(oldOpen.closest('article')?.textContent).toContain('Blue spark');
    act(() => {
      loaded = true;
      publishLater();
    });
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    act(() => {
      loaded = false;
      recordAllThreadsRemovals(
        captureCacheStoreWriteLease(SESSION, room.roomId),
        new Set([original.result.event_id])
      );
    });
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByText('Blue spark')).toBeNull();
  } else if (kind.startsWith('removed')) {
    await screen.findByRole('button', { name: 'Open' });
    const removed = kind === 'removed-edit' ? edit : original;
    act(() =>
      recordAllThreadsRemovals(
        captureCacheStoreWriteLease(SESSION, room.roomId),
        new Set([removed.result.event_id])
      )
    );
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
    expect(screen.queryByText('Blue spark')).toBeNull();
    expect(screen.getByText(/No results found/)).toBeTruthy();
  } else if (['superseded', 'wrong-sender', 'cold-pair', 'cold-edited-away'].includes(kind)) {
    expect(await screen.findByText(/No results found/)).toBeTruthy();
  } else {
    const open = await screen.findByRole('button', { name: 'Open' });
    expect(open.closest('article')?.textContent).toContain(
      kind === 'cold-duplicate' ? 'Blue glass' : title
    );
    expect(screen.getAllByRole('button', { name: 'Open' })).toHaveLength(1);
    expect(open.getAttribute('data-thread-root-id')).toBe(kind === 'unknown' ? null : root);
    expect(open.getAttribute('data-event-id')).toBe(original.result.event_id);
    const summary = screen.queryByRole('group', { name: 'AI thread summary' });
    expect(!!summary).toBe(kind !== 'unknown');
  }
  expect(search).toHaveBeenCalledTimes(1);
  expect(fetchRoomEvent).not.toHaveBeenCalled();
});

it.each([
  'new title',
  'new edit',
  'page before lookup',
  'page after lookup',
  'loaded edit',
  'removed',
  'eligible',
  'eligible after title collapse',
  'unavailable',
  'changed query',
  'unmounted',
] as const)('checks an unresolved edit again at Open (%s)', async (outcome) => {
  const { rooms, scroll, search, fetchRoomEvent, unmount } = mount();
  const room = rooms[0]!;
  const roomId = room.roomId;
  const rootId = `$open-root-${outcome}`;
  const original = hit(`$open-notice-${outcome}`, roomId, 'Old plan', 1, {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
  const edit = hit('$open-edit', roomId, '* Blue spark', 2, {
    'm.new_content': { ...original.result.content, body: 'Blue spark' },
    'm.relates_to': { rel_type: 'm.replace', event_id: original.result.event_id },
  });
  const lookup = deferred<typeof original.result>();
  fetchRoomEvent.mockReturnValue(lookup.promise);
  const collapsed = outcome === 'eligible after title collapse';
  const other = collapsed
    ? hit('$earlier-title', roomId, 'Blue spark older', 1, original.result.content)
    : hit('$other-open', roomId, 'Blue spark ordinary', 1);
  if (collapsed) other.result.content.body = 'Blue spark older';
  const next =
    outcome === 'new edit' || outcome.startsWith('page ') ? deferred<ISearchResponse>() : undefined;
  const commitNewPage = async () => {
    const newer = hit('$page-two-title', roomId, 'Blue glass', 3, original.result.content);
    newer.result.content.body = 'Blue glass';
    const committed = hit('$page-two-ordinary', roomId, 'Blue spark on page two', 0);
    await act(async () => next?.resolve(response([newer, committed])));
    await screen.findByText('Blue spark on page two');
  };
  search.mockResolvedValueOnce(response(collapsed ? [other, edit] : [edit, other], next && 'next'));
  if (next) {
    search.mockReturnValueOnce(next.promise);
    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 3200 },
    });
  }
  submit('"blue spark"');
  const rows = await screen.findAllByRole('button', { name: 'Open' });
  const open = rows[collapsed ? 1 : 0];
  expect(screen.getByRole('status').textContent).toMatch(/^2 results/);
  expect(fetchRoomEvent).not.toHaveBeenCalled();
  if (next) {
    scroll.scrollTop = 2800;
    fireEvent.scroll(scroll);
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
  }
  if (outcome === 'loaded edit') {
    const notice = new MatrixEvent(original.result);
    notice.makeReplaced(
      new MatrixEvent(
        hit('$synced-new-edit', roomId, '* Blue glass', 3, {
          'm.new_content': { ...original.result.content, body: 'Blue glass' },
          'm.relates_to': { rel_type: 'm.replace', event_id: original.result.event_id },
        }).result
      )
    );
    vi.spyOn(room, 'findEventById').mockImplementation((id) =>
      id === original.result.event_id ? notice : undefined
    );
  }
  fireEvent.click(open!);
  if (outcome === 'loaded edit') expect(fetchRoomEvent).not.toHaveBeenCalled();
  else expect(fetchRoomEvent).toHaveBeenCalledExactlyOnceWith(roomId, original.result.event_id);
  if (outcome === 'page before lookup') await commitNewPage();
  if (outcome === 'changed query') {
    submit('no matches');
    await screen.findByText(/No results found/);
  }
  if (outcome === 'unmounted') unmount();
  await act(async () => {
    if (outcome === 'new title')
      storeThreadSummaryInState(SESSION, roomId, rootId, {
        eventId: '$open-later',
        eventTs: 3,
        summaryText: 'Blue glass',
      });
    if (outcome === 'new edit')
      original.result.unsigned = {
        'm.relations': {
          'm.replace': {
            event_id: '$open-newer-edit',
            sender: USER,
            origin_server_ts: 3,
            content: { 'm.new_content': { ...original.result.content, body: 'Blue glass' } },
          },
        },
      };
    if (outcome === 'removed') {
      original.result.content = {};
      original.result.unsigned = {
        redacted_because: {
          ...hit('$redaction', roomId, '', 3).result,
          type: 'm.room.redaction',
          unsigned: {},
        },
      };
    }
    if (outcome === 'unavailable') lookup.reject(new Error('Event unavailable'));
    else lookup.resolve(original.result);
  });
  if (collapsed || outcome === 'eligible' || outcome === 'page after lookup')
    expect(openRoom.thread).toHaveBeenCalledExactlyOnceWith(
      roomId,
      rootId,
      undefined,
      expect.anything()
    );
  else expect(openRoom.thread).not.toHaveBeenCalled();
  if (outcome === 'unavailable')
    expect(openRoom.room).toHaveBeenCalledExactlyOnceWith(
      roomId,
      original.result.event_id,
      expect.anything()
    );
  else expect(openRoom.room).not.toHaveBeenCalled();
  if (outcome === 'changed query' || outcome === 'unmounted') return;
  if (outcome === 'page after lookup') await commitNewPage();
  if (outcome.startsWith('page ')) {
    await waitFor(() => expect(screen.queryByText('Blue spark', { exact: true })).toBeNull());
    expect(screen.getAllByRole('button', { name: 'Open' })).toHaveLength(2);
    expect(screen.getByRole('status').textContent).toMatch(/^2 results/);
    expect(openRoom.thread).toHaveBeenCalledTimes(outcome === 'page after lookup' ? 1 : 0);
    expect(fetchRoomEvent).toHaveBeenCalledOnce();
  } else if (outcome !== 'eligible' && outcome !== 'unavailable') {
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Open' })).toHaveLength(1);
      expect(screen.getByRole('status').textContent).toMatch(/^1 result/);
    });
  } else expect(screen.getAllByRole('button', { name: 'Open' })).toHaveLength(2);
  if (next && outcome === 'new edit') {
    await act(async () =>
      next.resolve(response([hit('$page-two', roomId, 'Blue spark follow-up', 0)]))
    );
    await screen.findByText('Blue spark follow-up');
    expect(screen.getByRole('status').textContent).toMatch(/^2 results/);
    expect(screen.queryByText('Blue spark', { exact: true })).toBeNull();
    expect(fetchRoomEvent).toHaveBeenCalledOnce();
  }
});

it.each(['Blue spark pending', 'Original plan'])(
  're-matches %s after a bundled ordinary edit is redacted',
  async (body) => {
    const { roomIds, search } = mount();
    const roomId = roomIds[0]!;
    const original = hit(`$ordinary-${body}`, roomId, body, 1);
    original.result.unsigned = {
      'm.relations': {
        'm.replace': {
          event_id: `$ordinary-edit-${body}`,
          sender: USER,
          origin_server_ts: 2,
          content: { 'm.new_content': { body: 'Blue spark approved', msgtype: 'm.text' } },
        },
      },
    };
    search.mockResolvedValueOnce(response([original]));
    submit('"blue spark"');
    await screen.findByRole('button', { name: 'Open' });
    act(() =>
      recordAllThreadsRemovals(
        captureCacheStoreWriteLease(SESSION, roomId),
        new Set([`$ordinary-edit-${body}`])
      )
    );
    expect(screen.queryByText(/approved/)).toBeNull();
    if (body.startsWith('Blue')) expect(screen.getByText(/pending/)).toBeTruthy();
    else expect(screen.getByText(/No results found/)).toBeTruthy();
  }
);

it('rejects a word found only in an intermediate edit of the winning notice', async () => {
  const { roomIds, search } = mount();
  const roomId = roomIds[0]!;
  const rootId = '$intermediate-root';
  const original = hit('$intermediate-notice', roomId, 'Project plan', 1, {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
  const edit = hit('$middle-edit', roomId, '* Roadmap draft', 2, {
    'm.new_content': { ...original.result.content, body: 'Roadmap draft' },
    'm.relates_to': { rel_type: 'm.replace', event_id: original.result.event_id },
  });
  storeThreadSummaryInState(SESSION, roomId, rootId, {
    eventId: original.result.event_id,
    replacingEventId: '$newest-edit',
    eventTs: 3,
    summaryText: 'Budget approved',
  });
  search.mockResolvedValueOnce(response([edit, original]));
  submit('roadmap');
  expect(await screen.findByText(/No results found/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
});

it('does not promote a notice edited to ordinary text to a title', async () => {
  const { roomIds, search } = mount();
  const roomId = roomIds[0]!;
  const root = '$regular-text-root';
  const notice = hit('$removed-title-marker', roomId, 'Budget draft', 1, {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
    'm.relates_to': { rel_type: 'm.thread', event_id: root },
  });
  notice.result.unsigned = {
    'm.relations': {
      'm.replace': hit('$regular-text-edit', roomId, '* Blue spark', 3, {
        'm.new_content': { msgtype: 'm.text', body: 'Blue spark' },
        'm.relates_to': { rel_type: 'm.replace', event_id: notice.result.event_id },
      }).result,
    },
  };
  storeThreadSummaryInState(SESSION, roomId, root, {
    eventId: '$budget',
    eventTs: 2,
    summaryText: 'Budget',
  });
  search.mockResolvedValueOnce(response([notice]));
  submit('"blue spark"');
  const open = await screen.findByRole('button', { name: 'Open' });
  fireEvent.click(open);
  expect(openRoom.thread).toHaveBeenCalledWith(
    roomId,
    root,
    notice.result.event_id,
    expect.anything()
  );
});

it('does not resurrect a server title whose live edit removed the marker', async () => {
  const { rooms, search } = mount();
  const room = rooms[0]!;
  const roomId = room.roomId;
  const original = hit('$live-title', roomId, 'Blue spark', 1, {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': true,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
  });
  const live = new MatrixEvent(original.result);
  live.makeReplaced(
    new MatrixEvent(
      hit('$live-edit', roomId, '* Budget', 2, {
        'm.new_content': { msgtype: 'm.text', body: 'Budget' },
        'm.relates_to': { rel_type: 'm.replace', event_id: original.result.event_id },
      }).result
    )
  );
  vi.spyOn(room, 'findEventById').mockReturnValue(live);
  search.mockResolvedValueOnce(response([original]));
  submit('"blue spark"');
  expect(await screen.findByText(/No results found/)).toBeTruthy();
});

it.each(['live', 'bundled'] as const)(
  'opens a %s title-to-text edit as an ordinary reply',
  async (source) => {
    const { rooms, search } = mount();
    const room = rooms[0]!;
    const root = '$text-reply-root';
    const original = hit('$text-reply', room.roomId, 'Blue spark before', 1, {
      msgtype: 'm.notice',
      'io.mindroom.thread_summary': true,
      'm.relates_to': { rel_type: 'm.thread', event_id: root },
    }).result;
    const edit = hit('$text-reply-edit', room.roomId, '* Blue spark after', 2, {
      'm.new_content': { msgtype: 'm.text', body: 'Blue spark after' },
      'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
    });
    if (source === 'live') {
      const live = new MatrixEvent(original);
      live.makeReplaced(new MatrixEvent(edit.result));
      vi.spyOn(room, 'findEventById').mockImplementation((id) =>
        id === live.getId() ? live : undefined
      );
    } else {
      original.unsigned = { 'm.relations': { 'm.replace': edit.result } };
    }
    search.mockResolvedValueOnce(response([{ ...edit, result: original }]));
    submit('"blue spark"');
    const open = await screen.findByRole('button', { name: 'Open' });
    expect(open.closest('article')?.textContent).toContain('Blue spark after');
    expect(screen.queryByRole('group', { name: 'AI thread summary' })).toBeNull();
    fireEvent.click(open);
    expect(openRoom.thread).toHaveBeenCalledExactlyOnceWith(
      room.roomId,
      root,
      original.event_id,
      expect.anything()
    );
  }
);
