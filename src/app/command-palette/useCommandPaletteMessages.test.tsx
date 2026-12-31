// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import type { ISearchResponse } from 'matrix-js-sdk';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearThreadSummarySharedState,
  forgetRedactedThreadSummaries,
  storeThreadSummaryInState,
} from '../event-store/threads/threadSummaryState';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../threads/cross-room/crossRoomThreadIndex';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { allRoomsAtom } from '../matrix/state/roomList';
import { parseRecallQuery } from '../search/recallIndex';
import {
  captureCacheStoreWriteLease,
  recordAllThreadsRemovals,
} from '../event-store/cache/eventRepository';
import { recallTargetKey } from '../event-store/cache/keywordEntries';
import { revealHomeRoomOptions } from '../routes/roomNavigateState';
import {
  COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS,
  hasEncryptedRooms,
  useCommandPaletteMessages,
} from './useCommandPaletteMessages';

type PendingSearch = {
  term: string;
  signal?: AbortSignal;
  resolve: (response: ISearchResponse) => void;
  reject: (error: Error) => void;
};

const openHit = vi.hoisted(() => vi.fn());
const { accountData, client, navigate, openResult, pending, roomEvents, rooms } = vi.hoisted(() => {
  const searches: PendingSearch[] = [];
  const loaded = new Map<string, unknown>();
  const makeRoom = (roomId: string) => ({
    roomId,
    name: `Room ${roomId.slice(1, roomId.indexOf(':'))}`,
    getMember: () => null,
    hasEncryptionStateEvent: () => false,
    membersLoaded: () => true,
    getMyMembership: vi.fn(() => 'join'),
    isSpaceRoom: () => false,
    getAccountData: () => undefined,
    currentState: { getStateEvents: () => null },
    findEventById: (id: string) => {
      const event = loaded.get(`${roomId}:${id}`);
      return event ? { isRedacted: () => false, ...event } : undefined;
    },
    getThread: () => undefined,
  });
  const rooms = new Map<string, ReturnType<typeof makeRoom>>();
  return {
    rooms,
    pending: searches,
    roomEvents: loaded,
    navigate: vi.fn(),
    openResult: vi.fn(),
    accountData: { ignored: [] as string[] },
    client: {
      getUserId: () => '@me:example.org',
      getRoom: (roomId: string) => {
        if (!rooms.has(roomId)) rooms.set(roomId, makeRoom(roomId));
        return rooms.get(roomId)!;
      },
      isUserIgnored: vi.fn(() => false),
      fetchRoomEvent: vi.fn(),
      search: vi.fn(
        (
          { body }: { body: { search_categories: { room_events: { search_term: string } } } },
          signal?: AbortSignal
        ) =>
          new Promise<ISearchResponse>((resolve, reject) => {
            searches.push({
              term: body.search_categories.room_events.search_term,
              signal,
              resolve,
              reject,
            });
          })
      ),
    },
  };
});

vi.mock('../matrix/hooks/useIgnoredUsers', () => ({ useIgnoredUsers: () => accountData.ignored }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({ sessionId: 'test-session' }),
}));
vi.mock('../event-store/cache/db', () => ({
  loadCachedThreadSummaries: vi.fn().mockResolvedValue(new Map()),
  saveCachedThreadSummaries: vi.fn().mockResolvedValue(undefined),
  saveCachedThreadSummary: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../navigation/useRoomNavigate', () => ({
  useRoomNavigate: () => ({ navigateRoom: openHit, navigateRoomThread: openHit }),
}));
vi.mock('../search/useOpenSearchResult', async (importOriginal) => {
  const { useOpenSearchResult } =
    await importOriginal<typeof import('../search/useOpenSearchResult')>();
  return {
    useOpenSearchResult: () => {
      const open = useOpenSearchResult();
      return (...args: Parameters<typeof open>) => {
        openResult(...args);
        return open(...args);
      };
    },
  };
});

const ROOM = '!ops:example.org';
const hitOf = (
  eventId: string,
  body: string,
  extra?: Record<string, unknown>,
  unsigned?: Record<string, unknown>
) => ({
  rank: 1,
  context: {},
  result: {
    event_id: eventId,
    room_id: ROOM,
    sender: '@alice:example.org',
    origin_server_ts: 1_700_000_000_000,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body, ...extra },
    ...(unsigned ? { unsigned } : {}),
  },
});
const responseOf = (...results: ReturnType<typeof hitOf>[]) =>
  ({
    search_categories: { room_events: { highlights: ['walrus'], count: results.length, results } },
  }) as unknown as ISearchResponse;
const responseWith = (eventId: string, body: string) => responseOf(hitOf(eventId, body));

const store = createStore();
const makeEntry = (rootId: string, title?: string, rootPreviewText = '') =>
  ({
    key: getCrossRoomThreadIndexKey(ROOM, rootId),
    summaryText: title ?? rootPreviewText,
    rootPreviewText,
    threadRecord: { presentation: { summaryInfo: title ? { summaryText: title } : undefined } },
  }) as unknown as CrossRoomThreadIndexEntry;
const setIndex = (entries: CrossRoomThreadIndexEntry[], rev?: [string, string][]) =>
  store.set(crossRoomThreadIndexAtom, {
    ...emptyCrossRoomThreadIndexSnapshot(),
    entries: new Map(entries.map((e) => [e.key, e])),
    ...(rev && {
      eventIdToThreadRoots: new Map([[ROOM, new Map(rev.map(([i, r]) => [i, new Set([r])]))]]),
    }),
  });

const renderMessages = (
  text: string,
  enabled = true,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) => {
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ROOM] });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>
        <DestinationTestProvider navigate={navigate}>{children}</DestinationTestProvider>
      </QueryClientProvider>
    </Provider>
  );
  return renderHook(
    (props: { text: string; enabled: boolean }) =>
      useCommandPaletteMessages(parseRecallQuery(props.text), props.enabled),
    { wrapper, initialProps: { text, enabled } }
  );
};

const searchHits = async (res: ISearchResponse, qc?: QueryClient) => {
  const hook = renderMessages('walrus', true, qc);
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () => pending.shift()?.resolve(res));
  return hook;
};

const setOnline = (online: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online);
const notifyConnectivity = (online: boolean) =>
  act(async () => {
    window.dispatchEvent(new Event(online ? 'online' : 'offline'));
  });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  onlineManager.setOnline(true);
  pending.length = 0;
  roomEvents.clear();
  rooms.clear();
  client.isUserIgnored.mockReset();
  accountData.ignored = [];
  clearThreadSummarySharedState();
  store.set(crossRoomThreadIndexAtom, emptyCrossRoomThreadIndexSnapshot());
  client.search.mockClear();
  client.fetchRoomEvent.mockReset();
  navigate.mockClear();
  openResult.mockClear();
  openHit.mockClear();
});

describe('useCommandPaletteMessages', () => {
  it('waits for typing to pause and then asks once, for the last text', async () => {
    const { result, rerender } = renderMessages('w');
    rerender({ text: 'wa', enabled: true });
    rerender({ text: 'wal', enabled: true });
    expect(result.current.status).toBe('loading');
    expect(client.search).not.toHaveBeenCalled();
    await waitFor(() => expect(client.search).toHaveBeenCalledTimes(1));
    expect(pending.map((search) => search.term)).toEqual(['wal']);
  });

  it('never shows the hits of an older text that answers late, and aborts its request', async () => {
    const { result, rerender } = renderMessages('wal');
    await waitFor(() => expect(pending).toHaveLength(1));
    rerender({ text: 'walrus', enabled: true });
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(pending).toHaveLength(2));
    const [older, newer] = pending;
    expect(older?.signal?.aborted).toBe(true);

    await act(async () => newer?.resolve(responseWith('$new', 'a walrus on the beach')));
    await waitFor(() => expect(result.current.status).toBe('done'));
    await act(async () => older?.resolve(responseWith('$old', 'a wallaby')));

    expect(result.current.items.map((item) => item.id)).toEqual([
      recallTargetKey('message', ROOM, '$new'),
    ]);
    expect(result.current.items[0]).toMatchObject({
      senderName: 'alice',
      roomName: 'Room ops',
      snippet: 'a walrus on the beach',
      highlights: ['walrus'],
      timestamp: 1_700_000_000_000,
    });
  });

  it('withdraws cached hits on disconnect, keeps them out on reopen, and refetches on reconnect', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const online = await searchHits(responseWith('$cached', 'Walrus on the beach'), queryClient);
    await waitFor(() => expect(online.result.current.items).toHaveLength(1));
    void online.result.current.items[0]!.openRecall();
    const authorize = openResult.mock.lastCall?.[2].authorize as () => boolean;
    expect(authorize()).toBe(true);

    // The browser snapshot changes before React processes the event and withdraws the row.
    setOnline(false);
    expect(authorize()).toBe(false);
    await notifyConnectivity(false);
    expect(online.result.current).toMatchObject({ status: 'offline', items: [] });
    online.unmount();

    const offline = renderMessages('walrus', true, queryClient);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, COMMAND_PALETTE_MESSAGE_SEARCH_DELAY_MS));
    });
    expect(offline.result.current).toMatchObject({ status: 'offline', items: [] });
    expect(client.search).toHaveBeenCalledTimes(1);
    setOnline(true);
    await notifyConnectivity(true);
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(pending[0]?.term).toBe('walrus');
    const ids = () => offline.result.current.items.map(({ id }) => id);
    expect(offline.result.current).toMatchObject({ status: 'done', refreshing: true });
    expect(ids()).toEqual([recallTargetKey('message', ROOM, '$cached')]);
    await act(async () => pending.shift()?.resolve(responseWith('$fresh', 'Walrus at the pier')));
    await waitFor(() => expect(ids()).toEqual([recallTargetKey('message', ROOM, '$fresh')]));
    expect(offline.result.current).toMatchObject({ status: 'done', refreshing: false });
  });

  it('aborts an outstanding query when offline and ignores its late response', async () => {
    const { result } = renderMessages('walrus');
    await waitFor(() => expect(pending).toHaveLength(1));
    const request = pending[0]!;
    setOnline(false);
    await notifyConnectivity(false);
    expect(request.signal?.aborted).toBe(true);
    await act(async () => request.resolve(responseWith('$late', 'Walrus at the pier')));
    expect(result.current).toMatchObject({ status: 'offline', items: [] });
    expect(client.search).toHaveBeenCalledTimes(1);
  });

  it('shows a hit by its latest edit as plain text, without Markdown syntax', async () => {
    const { result } = renderMessages('walrus');
    await waitFor(() => expect(pending).toHaveLength(1));
    const response = responseWith('$reply', 'Thinking... walrus');
    const hit = response.search_categories.room_events.results?.[0];
    if (!hit) throw new Error('no hit');
    const body = 'The **walrus** plan: see the [list](https://example.org) and `run it`.';
    hit.result.unsigned = {
      'm.relations': {
        'm.replace': {
          event_id: '$edit',
          sender: hit.result.sender,
          content: { body: `* ${body}`, 'm.new_content': { msgtype: 'm.text', body } },
        },
      },
    };
    await act(async () => pending[0]?.resolve(response));
    await waitFor(() => expect(result.current.status).toBe('done'));

    expect(result.current.items[0]?.snippet).toBe('The walrus plan: see the list and run it.');
  });

  it("shows the tool calls of an agent's reply, which Matrix holds without them", async () => {
    trustAgentsOfViewer('@me:example.org');
    const { result } = renderMessages('walrus');
    await waitFor(() => expect(pending).toHaveLength(1));
    const response = responseWith('$reply', 'The walrus plan.\n\nDone.');
    const hit = response.search_categories.room_events.results?.[0];
    if (!hit) throw new Error('no hit');
    hit.result.sender = '@mindroom_helper:example.org';
    Object.assign(hit.result.content, {
      format: 'org.matrix.custom.html',
      formatted_body: '<p>The walrus plan.</p>\n<p>Done.</p>\n',
      'io.mindroom.tool_trace': {
        version: 3,
        events: [{ type: 'tool_call_completed', tool_name: 'shell', body_line: 2, at: 1 }],
      },
    });
    await act(async () => pending[0]?.resolve(response));
    await waitFor(() => expect(result.current.status).toBe('done'));

    expect(result.current.items[0]?.snippet).toBe('The walrus plan. 🔧 shell [1] Done.');
  });

  it('starts a snippet a few words before a late match, in right-to-left text too', async () => {
    const { result } = renderMessages('walrus');
    await waitFor(() => expect(pending).toHaveLength(1));
    const body =
      'بالتأكيد. ارتفع معدل الاستخدام بنسبة 12% وتم إصلاح الخطأ WALRUS-88 في الإصدار الأخير.';
    await act(async () => pending[0]?.resolve(responseWith('$arabic', body)));
    await waitFor(() => expect(result.current.status).toBe('done'));

    const snippet = result.current.items[0]?.snippet ?? '';
    expect(snippet).toBe('…وتم إصلاح الخطأ WALRUS-88 في الإصدار الأخير.');
    expect(snippet.indexOf('WALRUS')).toBeLessThan(21);
  });

  it('keeps a short, surrogate-safe lead before a late CJK substring match', async () => {
    const term = '我给你驳回';
    const context = '𠮷请稍等片刻再看';
    const late = `${context}${term}了需要补充材料`;
    const early = `先${term}了需要补充材料`;
    const { result } = renderMessages(term);
    await waitFor(() => expect(pending).toHaveLength(1));
    const response = responseOf(
      hitOf('$late', `${'请稍等片刻'.repeat(40)}${late}`),
      hitOf('$early', early),
      hitOf('$unmarked', '请稍等片刻再看')
    );
    response.search_categories.room_events.highlights = [term];
    await act(async () => pending[0]?.resolve(response));
    await waitFor(() => expect(result.current.status).toBe('done'));

    expect(result.current.items.map((item) => item.snippet)).toEqual([
      `…${late}`,
      early,
      '请稍等片刻再看',
    ]);
    expect(result.current.items.at(-1)?.recallRank?.tier).toBe(0);
  });

  it('leads to the first whole-word match, not to the word inside a longer one', async () => {
    const { result } = renderMessages('walrus');
    await waitFor(() => expect(pending).toHaveLength(1));
    const body = 'The walruses and subwalrus helpers stay put, then the plain walrus here.';
    await act(async () => pending[0]?.resolve(responseWith('$words', body)));
    await waitFor(() => expect(result.current.status).toBe('done'));

    expect(result.current.items[0]?.snippet).toBe('…then the plain walrus here.');
  });

  it.each([
    { query: 'blue spark', early: 'blue car', phrase: 'blue spark', highlights: ['blue', 'spark'] },
    {
      query: '"blue spark"',
      early: 'blue car',
      phrase: 'blue spark',
      highlights: ['blue', 'spark'],
    },
    {
      query: 'wait, what',
      early: 'wait a moment',
      phrase: 'wait, what',
      highlights: ['wait', 'what'],
    },
    { query: 'AI研究', early: 'AI notes', phrase: 'AI研究', highlights: ['AI', '研究'] },
  ])(
    'shows the server phrase for $query instead of an earlier single term',
    async ({ query, early, phrase, highlights }) => {
      const { result } = renderMessages(query);
      await waitFor(() => expect(pending).toHaveLength(1));
      const response = responseWith('$phrase', `${early} ${'garden '.repeat(48)}${phrase}`);
      response.search_categories.room_events.highlights = highlights;
      await act(async () => pending[0]?.resolve(response));
      await waitFor(() => expect(result.current.status).toBe('done'));

      const snippet = result.current.items[0]?.snippet ?? '';
      expect(snippet).toContain(phrase);
      expect(snippet.indexOf(phrase)).toBeLessThanOrEqual(21);
      expect(result.current.items[0]?.highlights).toEqual(highlights);
    }
  );

  // The first pass keeps 2,000 characters from 599 before the real match, which falls inside
  // "subwalrus" (or inside the two halves of "𝐀" in "sub𝐀walrus"); the cut-off tail must not
  // become the match the second pass centers on.
  it.each([
    ['inside a word', 'sub'],
    ['inside a letter written as a surrogate pair', 'sub\uD835\uDC00'],
  ])('reads no word cut %s at the edge of a long message as a match', async (_, cut) => {
    const { result } = renderMessages('walrus');
    await waitFor(() => expect(pending).toHaveLength(1));
    const head = `${'gamma '.repeat(400)}${cut.slice(0, -1)}`;
    const tail = `${cut.slice(-1)}walrus helpers`.padEnd(599);
    const body = `${head}${tail}walrus here. ${'omega '.repeat(400)}`;
    expect(body.indexOf(' walrus ') + 1 - 599).toBe(head.length);
    await act(async () => pending[0]?.resolve(responseWith('$cut', body)));
    await waitFor(() => expect(result.current.status).toBe('done'));

    expect(result.current.items[0]?.snippet).toMatch(/^…helpers walrus here\. omega/);
  });

  it('lists a retitled thread once, by its current title, beside what was said in it', async () => {
    const entry = makeEntry('$root', 'Walrus launch plan');
    setIndex([entry]);
    const { result } = renderMessages('walrus');
    await waitFor(() => expect(pending).toHaveLength(1));
    const response = responseWith('$said', 'walrus sighting');
    const [said] = response.search_categories.room_events.results ?? [];
    if (!said) throw new Error('no hit');
    const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } };
    const title = (eventId: string, body: string) => ({
      ...said,
      result: {
        ...said.result,
        event_id: eventId,
        content: {
          msgtype: 'm.notice',
          body,
          'io.mindroom.thread_summary': { version: 1 },
          ...relation,
        },
      },
    });
    said.result.content = { ...said.result.content, ...relation };
    response.search_categories.room_events.results = [
      title('$new', 'Walrus plan'),
      said,
      title('$old', 'Walrus sketch'),
    ];
    await act(async () => pending[0]?.resolve(response));
    await waitFor(() => expect(result.current.status).toBe('done'));

    expect(result.current.items).toMatchObject([
      {
        id: recallTargetKey('title', ROOM, '$root'),
        snippet: 'Walrus launch plan',
        threadName: undefined,
      },
      { id: recallTargetKey('message', ROOM, '$said'), threadName: 'Walrus launch plan' },
    ]);
  });

  it('selects the newest of two eligible title hits without local summary evidence', async () => {
    const { result } = renderMessages('"blue spark"');
    const notice = (id: string, body: string) =>
      hitOf(id, body, {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': { version: 1 },
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      });
    const old = notice('$old', 'Blue spark draft');
    const newest = notice('$new', 'Blue spark approved');
    newest.result.origin_server_ts++;
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending.shift()?.resolve(responseOf(old, newest)));
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.items.map(({ snippet, timestamp }) => [snippet, timestamp])).toEqual([
      ['Blue spark approved', old.result.origin_server_ts],
    ]);
  });

  it.each(['blue spark', 'blue sparkle'])(
    'matches and ranks a title now named %s',
    async (name) => {
      setIndex([makeEntry('$root', name)]);
      const { result } = renderMessages('"blue spark"');
      await waitFor(() => expect(pending).toHaveLength(1));
      const title = hitOf('$old', name === 'blue spark' ? 'Blue glass' : 'Blue spark', {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': { version: 1 },
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      });
      await act(async () => pending[0]?.resolve(responseOf(title)));
      await waitFor(() => expect(result.current.status).toBe('done'));
      expect(result.current.items.map(({ snippet }) => snippet)).toEqual(
        name === 'blue spark' ? [name] : []
      );
    }
  );

  it.each([false, true])('uses the server rename when it is newer (%s)', async (newer) => {
    const title = hitOf('$rename', 'Blue spark', {
      msgtype: 'm.notice',
      'io.mindroom.thread_summary': { version: 1, summary: 'Blue spark' },
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    });
    storeThreadSummaryInState('test-session', ROOM, '$root', {
      summaryText: 'Blue glass',
      eventId: '$known',
      eventTs: title.result.origin_server_ts + (newer ? -1 : 1),
    });
    const { result } = renderMessages('"blue spark"');
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending.shift()?.resolve(responseOf(title)));
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.items.map(({ snippet }) => snippet)).toEqual(newer ? ['Blue spark'] : []);
  });

  it.each(['Blue spark', '"Blue spark"', '"New harbor"', 'new harbor'])(
    'matches %s against the newest title revision',
    async (query) => {
      const titleContent = (summary: string) => ({
        msgtype: 'm.notice',
        body: summary,
        'io.mindroom.thread_summary': { version: 1, summary },
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      });
      const title = hitOf('$notice', 'Blue spark', titleContent('Blue spark'));
      storeThreadSummaryInState('test-session', ROOM, '$root', {
        summaryText: 'Old lighthouse',
        eventId: '$known',
        eventTs: title.result.origin_server_ts + 1,
      });
      const editId = query === 'new harbor' ? '$unquoted-title-edit' : '$title-edit';
      const edited = hitOf('$notice', 'Blue spark', title.result.content, {
        'm.relations': {
          'm.replace': {
            event_id: editId,
            sender: title.result.sender,
            origin_server_ts: title.result.origin_server_ts + 2,
            content: { 'm.new_content': titleContent('New harbor') },
          },
        },
      });
      const { result } = renderMessages(query);
      await waitFor(() => expect(pending).toHaveLength(1));
      await act(async () => pending.shift()?.resolve(responseOf(edited)));
      await waitFor(() => expect(result.current.status).toBe('done'));
      const matchesEdit = query.toLowerCase().includes('harbor');
      expect(result.current.items.map(({ snippet }) => snippet)).toEqual(
        matchesEdit ? ['New harbor'] : []
      );
      if (matchesEdit) {
        void result.current.items[0]?.openRecall();
        expect(openResult).toHaveBeenCalledWith(
          ROOM,
          { mainEventId: '$notice', threadRootId: '$root', threadTitle: true },
          { authorize: expect.any(Function) }
        );
        const authorize = openResult.mock.lastCall?.[2].authorize as () => boolean;
        expect(authorize()).toBe(true);
        act(() => recordRedaction(editId));
        expect(authorize()).toBe(false);
        expect(result.current.items).toEqual([]);
      }
    }
  );

  it.each(['author', 'foreign', 'withdrawn'] as const)(
    'matches a cold prefix only against a verified title (%s)',
    async (revision) => {
      const titleContent = (summary: string) => ({
        msgtype: 'm.notice',
        body: summary,
        'io.mindroom.thread_summary': { version: 1, summary },
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      });
      const title = hitOf('$prefix', 'Roadmap draft', titleContent('Roadmap draft'));
      title.result.unsigned = {
        'm.relations': {
          'm.replace': {
            event_id: '$prefix-edit',
            sender: revision === 'foreign' ? '@other:example.org' : title.result.sender,
            origin_server_ts: title.result.origin_server_ts + 1,
            content: {
              'm.new_content':
                revision === 'withdrawn'
                  ? { msgtype: 'm.text', body: 'Roadmaps approved' }
                  : titleContent('Roadmaps approved'),
            },
          },
        },
      };
      const { result } = renderMessages('roadmap');
      await waitFor(() => expect(pending).toHaveLength(1));
      await act(async () => pending.shift()?.resolve(responseOf(title)));
      await waitFor(() => expect(result.current.status).toBe('done'));
      expect(result.current.items.map(({ snippet }) => snippet)).toEqual(
        revision === 'withdrawn'
          ? []
          : [revision === 'foreign' ? 'Roadmap draft' : 'Roadmaps approved']
      );
    }
  );

  it.each([
    ['title', 'roadmaps', true],
    ['title', '"roadmaps"', false],
    ['withdrawn', 'roadmaps', false],
    ['ordinary', 'roadmaps', false],
  ] as const)(
    'ranks a cold %s edit for %s using its effective text',
    async (kind, query, shown) => {
      const title = {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': true,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      };
      const hit = hitOf('$notice', 'Roadmaps draft', kind === 'ordinary' ? {} : title);
      const replacement = {
        ...(kind === 'title' ? title : { msgtype: 'm.text' }),
        body: 'Roadmap approved',
      };
      hit.result.unsigned = {
        'm.relations': {
          'm.replace': {
            ...hit.result,
            event_id: '$edit',
            origin_server_ts: hit.result.origin_server_ts + 1,
            content: {
              msgtype: replacement.msgtype,
              body: '* Roadmap approved',
              'm.new_content': replacement,
              'm.relates_to': { rel_type: 'm.replace', event_id: '$notice' },
            },
          },
        },
      };
      const { result } = renderMessages(query);
      await waitFor(() => expect(pending).toHaveLength(1));
      await act(async () => pending.shift()?.resolve(responseOf(hit)));
      await waitFor(() => expect(result.current.status).toBe('done'));
      expect(
        result.current.items.map(({ id, snippet, recallRank }) => [id, snippet, recallRank?.tier])
      ).toEqual(shown ? [[recallTargetKey('title', ROOM, '$root'), 'Roadmap approved', 2]] : []);
    }
  );

  it('resolves sync/async m.replace replies, negative-caches standalone edits, and retries 503s', async () => {
    setIndex(
      [makeEntry('$rA', 'Loaded'), makeEntry('$rB', 'Indexed'), makeEntry('$rC', 'Fetched')],
      [['$repB', '$rB']]
    );
    roomEvents.set(`${ROOM}:$repA`, {
      getWireContent: () => ({ 'm.relates_to': { rel_type: 'm.thread', event_id: '$rA' } }),
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.fetchRoomEvent.mockImplementation(async (_r: string, id: string) => {
      if (id === '$repC') throw new Error('503');
      return { event_id: id, content: { msgtype: 'm.text', body: 'Solo' } };
    });
    const rep = (e: string, t: string) =>
      hitOf(e, '* walrus', { 'm.relates_to': { rel_type: 'm.replace', event_id: t } });
    const page = responseOf(
      rep('$eA', '$repA'),
      rep('$eB', '$repB'),
      rep('$eC', '$repC'),
      rep('$eS', '$solo')
    );
    const first = await searchHits(page, qc);
    await waitFor(() => expect(client.fetchRoomEvent).toHaveBeenCalledTimes(2));
    const names = (h: typeof first) => h.result.current.items.map((i) => i.threadName);
    expect(names(first)).toEqual(['Loaded', 'Indexed', undefined, undefined]);
    await expect(first.result.current.items[0]?.openRecall()).resolves.toBe(true);
    expect(openResult).toHaveBeenCalledWith(
      ROOM,
      { mainEventId: '$repA', threadRootId: '$rA' },
      { authorize: expect.any(Function) }
    );
    expect(openHit).toHaveBeenCalledExactlyOnceWith(ROOM, '$rA', '$repA', revealHomeRoomOptions);
    first.unmount();

    client.fetchRoomEvent.mockResolvedValueOnce({
      event_id: '$repC',
      content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$rC' } },
    });
    const second = renderMessages('walrus', true, qc);
    await waitFor(() => expect(names(second)).toEqual(['Loaded', 'Indexed', 'Fetched', undefined]));
    expect(client.fetchRoomEvent).toHaveBeenCalledTimes(3);
  });

  it('shows titles on titled roots and empty string (never root preview) on untitled roots', async () => {
    setIndex([makeEntry('$rT', 'Harbor roadmap', 'Root T'), makeEntry('$rU', undefined, 'Root U')]);
    const { result } = await searchHits(
      responseOf(hitOf('$rT', 'walrus T'), hitOf('$rU', 'walrus U'))
    );
    await waitFor(() => expect(result.current.items).toHaveLength(2));
    expect(result.current.items.map((i) => i.threadName)).toEqual(['Harbor roadmap', '']);
    void result.current.items[1]?.openRecall();
    expect(openResult).toHaveBeenCalledWith(
      ROOM,
      { mainEventId: '$rU', threadRootId: '$rU' },
      { authorize: expect.any(Function) }
    );
  });

  it('resolves titles from threadSummaryState and drops them cleanly on redaction', async () => {
    setIndex([makeEntry('$rS', undefined, 'Plain root fallback')]);
    const reply = hitOf('$repS', 'walrus', {
      'm.relates_to': { rel_type: 'm.thread', event_id: '$rS' },
    });
    const { result } = await searchHits(responseOf(reply));
    await waitFor(() => expect(result.current.items[0]?.threadName).toBe('Plain root fallback'));
    const info = { summaryText: 'Live title', eventId: '$sum1', eventTs: 2000 };
    act(() => {
      storeThreadSummaryInState('test-session', ROOM, '$rS', info);
    });
    await waitFor(() => expect(result.current.items[0]?.threadName).toBe('Live title'));
    act(() => forgetRedactedThreadSummaries('test-session', ROOM, new Set(['$sum1'])));
    await waitFor(() => expect(result.current.items[0]?.threadName).toBe('Plain root fallback'));
  });

  it('shares a newer bundled root title with replies listed before the root on the same page', async () => {
    storeThreadSummaryInState('test-session', ROOM, '$rB', {
      summaryText: 'Stale cached title',
      eventId: '$oldSum',
      eventTs: 1000,
    });
    const reply = hitOf('$repB', 'walrus reply', {
      'm.relates_to': { rel_type: 'm.thread', event_id: '$rB' },
    });
    const root = hitOf('$rB', 'walrus root', undefined, {
      'm.relations': {
        'm.thread': {
          'io.mindroom.title': {
            event_id: '$newSum',
            sender: '@mindroom_helper:example.org',
            type: 'm.room.message',
            origin_server_ts: 5000,
            content: {
              msgtype: 'm.notice',
              body: 'Fresh bundled title',
              'io.mindroom.thread_summary': { version: 1, summary: 'Fresh bundled title' },
              'm.relates_to': { rel_type: 'm.thread', event_id: '$rB' },
            },
          },
        },
      },
    });
    const { result } = await searchHits(responseOf(reply, root));
    await waitFor(() =>
      expect(result.current.items.map((i) => i.threadName)).toEqual([
        'Fresh bundled title',
        'Fresh bundled title',
      ])
    );
  });

  it('keeps a matching ordinary title revision separate from the bundled title in Messages', async () => {
    const titleContent = {
      msgtype: 'm.notice',
      'io.mindroom.thread_summary': true,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    };
    const edit = hitOf('$withdrawal', '* New harbor checklist', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$notice' },
      'm.new_content': { msgtype: 'm.text', body: 'New harbor checklist' },
    }).result;
    edit.origin_server_ts++;
    const notice = hitOf('$notice', 'New harbor draft', titleContent, {
      'm.relations': { 'm.replace': edit },
    });
    const root = hitOf('$root', 'New harbor context', undefined, {
      'm.relations': {
        'm.thread': {
          'io.mindroom.title': hitOf('$independent', 'Budget approved', titleContent).result,
        },
      },
    });
    const { result } = renderMessages('"new harbor"');
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending.shift()?.resolve(responseOf(notice, root)));
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.items.map(({ id, snippet }) => [id, snippet])).toEqual([
      [recallTargetKey('message', ROOM, '$notice'), 'New harbor checklist'],
      [recallTargetKey('message', ROOM, '$root'), 'New harbor context'],
    ]);
    const row = result.current.items[0]!;
    let current = true;
    const isCurrent = () => current;
    await expect(row.openRecall(isCurrent)).resolves.toBe(true);
    expect(openResult).toHaveBeenCalledWith(
      ROOM,
      {
        mainEventId: '$notice',
        threadRootId: '$root',
      },
      { authorize: expect.any(Function) }
    );
    const authorize = openResult.mock.lastCall?.[2].authorize as () => boolean;
    expect(authorize()).toBe(true);
    current = false;
    expect(authorize()).toBe(false);
    await expect(row.openRecall(isCurrent)).resolves.toBe(false);
    expect(openHit).toHaveBeenCalledExactlyOnceWith(
      ROOM,
      '$root',
      '$notice',
      revealHomeRoomOptions
    );
  });

  it.each(['same', 'foreign'] as const)(
    'does not reuse a legacy cached title placement without the original sender (%s)',
    async (sender) => {
      const titleContent = {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': true,
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      };
      const notice = hitOf('$notice', 'New harbor draft', titleContent).result;
      const edit = hitOf('$edit', '* New harbor checklist', {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$notice' },
        'm.new_content': { ...titleContent, body: 'New harbor checklist' },
      });
      edit.result.origin_server_ts++;
      if (sender === 'foreign') edit.result.sender = '@mallory:example.org';
      client.fetchRoomEvent.mockResolvedValueOnce(notice);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(['search-edit-thread', client.getUserId(), ROOM, '$notice'], {
        threadRootId: '$root',
        threadTitle: true,
      });
      const { result } = renderMessages('"new harbor"', true, qc);
      await waitFor(() => expect(pending).toHaveLength(1));
      await act(async () => pending.shift()?.resolve(responseOf(edit)));
      await waitFor(() =>
        expect(client.fetchRoomEvent).toHaveBeenCalledExactlyOnceWith(ROOM, '$notice')
      );
      await waitFor(() =>
        expect(result.current.items.map(({ id }) => id)).toEqual(
          sender === 'same' ? [recallTargetKey('title', ROOM, '$root')] : []
        )
      );
    }
  );

  it('reports a failed search as an error', async () => {
    const { result } = renderMessages('walrus');
    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => pending[0]?.reject(new Error('M_UNKNOWN')));
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.items).toEqual([]);
  });

  it('asks nothing while disabled or without text, and opens the page for a term', async () => {
    const { result, rerender } = renderMessages('walrus', false);
    rerender({ text: '', enabled: true });
    expect(result.current.status).toBe('idle');
    await new Promise((resolve) => {
      setTimeout(resolve, 300);
    });
    expect(client.search).not.toHaveBeenCalled();
    result.current.openSearchPage('walrus');
    expect(navigate).toHaveBeenCalledWith('/home/search/?term=walrus&global=true');
  });

  it.each(['   ', '  C:\\work\\notes  ', 'a'.repeat(256)])(
    'opens unrestricted local search text %j',
    (query) => {
      const { result } = renderMessages('', false);
      act(() => result.current.openSearchPage(query));
      const params = new URLSearchParams();
      if (query.trim()) params.set('term', query.trim());
      params.set('global', 'true');
      expect(navigate).toHaveBeenCalledExactlyOnceWith(`/home/search/?${params}`);
    }
  );
});

describe('hasEncryptedRooms', () => {
  const room = (encrypted: boolean) => ({ hasEncryptionStateEvent: () => encrypted });

  it('is true only when at least one joined room is encrypted', () => {
    expect(hasEncryptedRooms([])).toBe(false);
    expect(hasEncryptedRooms([room(false), undefined, null])).toBe(false);
    expect(hasEncryptedRooms([room(false), room(true)])).toBe(true);
  });
});

it('sends quotes unchanged and keeps literal candidates from effective visible text', async () => {
  const { result } = renderMessages('“blue spark”');
  await waitFor(() => expect(pending[0]?.term).toBe('“blue spark”'));
  await act(async () =>
    pending.shift()?.resolve(
      responseOf(
        hitOf('$literal', 'A blué, spark appeared.'),
        hitOf('$reversed', 'A spark that was blue.'),
        hitOf(
          '$edited',
          'A blue spark',
          {},
          {
            'm.relations': {
              'm.replace': {
                event_id: '$edit',
                sender: '@alice:example.org',
                content: {
                  msgtype: 'm.text',
                  body: '* The spark was blue',
                  'm.new_content': { msgtype: 'm.text', body: 'The spark was blue' },
                  'm.relates_to': { rel_type: 'm.replace', event_id: '$edited' },
                },
              },
            },
          }
        )
      )
    )
  );
  await waitFor(() =>
    expect(result.current.items.map((row) => row.id)).toEqual([
      recallTargetKey('message', ROOM, '$literal'),
    ])
  );
});

it('keeps the server hit for a quoted vowel mark between digits', async () => {
  const { result } = renderMessages('"ー"');
  await waitFor(() => expect(pending[0]?.term).toBe('"ー"'));
  await act(async () =>
    pending.shift()?.resolve(responseOf(hitOf('$match', '3ー0'), hitOf('$other', '3-0')))
  );
  await waitFor(() => expect(result.current.status).toBe('done'));
  expect(result.current.items.map((row) => row.id)).toEqual([
    recallTargetKey('message', ROOM, '$match'),
  ]);
});

const recordRedaction = (id: string) =>
  recordAllThreadsRemovals(captureCacheStoreWriteLease('test-session', ROOM), new Set([id]));

it('filters a cached server copy when a redaction arrives for an unloaded event', async () => {
  const view = await searchHits(responseWith('$vanished', 'walrus search hit'));
  await waitFor(() => expect(view.result.current.items).toHaveLength(1));
  act(() => recordRedaction('$vanished'));
  expect(view.result.current.items).toHaveLength(0);
});

it('withdraws and revokes a server title, but not a reply, when its root is redacted', async () => {
  const rootId = '$removed-title-root';
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
  const { result } = await searchHits(
    responseOf(
      hitOf('$notice', 'Walrus title', {
        ...relation,
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': { version: 1 },
      }),
      hitOf('$reply', 'Walrus reply', relation)
    )
  );
  const titleId = recallTargetKey('title', ROOM, rootId);
  const replyId = recallTargetKey('message', ROOM, '$reply');
  const ids = () => result.current.items.map(({ id }) => id);
  await waitFor(() => expect(ids()).toEqual([titleId, replyId]));
  const checks = result.current.items.map((row) => {
    void row.openRecall();
    return openResult.mock.lastCall?.[2].authorize as () => boolean;
  });
  expect(checks.map((authorize) => authorize())).toEqual([true, true]);
  act(() => recordRedaction(rootId));
  expect(ids()).toEqual([replyId]);
  expect(checks.map((authorize) => authorize())).toEqual([false, true]);
});

it('starts opening immediately but does not navigate if disconnected before the thread lookup ends', async () => {
  let finish!: (event: unknown) => void;
  client.fetchRoomEvent.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const { result } = await searchHits(responseWith('$slow', 'Walrus reply'));
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  const opened = result.current.items[0]!.openRecall();
  expect(client.fetchRoomEvent).toHaveBeenCalledExactlyOnceWith(ROOM, '$slow');

  setOnline(false);
  await notifyConnectivity(false);
  finish({ content: { 'm.relates_to': { rel_type: 'm.thread', event_id: '$root' } } });
  await expect(opened).resolves.toBe(false);
  expect(openHit).not.toHaveBeenCalled();
});

it('withdraws the text of a bundled edit when the edit is redacted', async () => {
  const { result } = await searchHits(
    responseOf(
      hitOf(
        '$original',
        'Original text',
        {},
        {
          'm.relations': {
            'm.replace': {
              event_id: '$edit',
              sender: '@alice:example.org',
              content: {
                msgtype: 'm.text',
                'm.new_content': { msgtype: 'm.text', body: 'walrus edit' },
              },
            },
          },
        }
      )
    )
  );
  await waitFor(() => expect(result.current.items[0]?.snippet).toBe('walrus edit'));
  act(() => recordRedaction('$edit'));
  expect(result.current.items).toEqual([]);
});

it.each(['ignored', 'left'])('filters cached search rows when the sender is %s', async (reason) => {
  const view = await searchHits(responseWith('$hit', 'walrus search hit'));
  await waitFor(() => expect(view.result.current.items).toHaveLength(1));
  act(() => {
    if (reason === 'ignored') {
      client.isUserIgnored.mockReturnValue(true);
      accountData.ignored = ['@alice:example.org'];
    } else {
      client.getRoom(ROOM).getMyMembership.mockReturnValue('leave');
      store.set(allRoomsAtom, { type: 'DELETE', roomId: ROOM });
    }
  });
  view.rerender({ text: 'walrus', enabled: true });
  expect(view.result.current.items).toHaveLength(0);
});
