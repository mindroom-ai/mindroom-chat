// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import {
  ClientEvent,
  createClient,
  type MatrixClient,
  MatrixEvent,
  Room,
  SearchOrderBy,
  type Thread,
  type ISearchResponse,
} from 'matrix-js-sdk';
import { Provider, createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearThreadSummarySharedState,
  forgetRedactedThreadSummaries,
  storeThreadSummaryInState,
} from '../event-store/threads/threadSummaryState';
import {
  buildCrossRoomThreadIndexEntry,
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../threads/cross-room/crossRoomThreadIndex';
import { keepSyncedEdits } from '../matrix/client/syncedEdits';
import { trustAgentsOfViewer } from '../matrix/protocol/untrustedContent';
import { allRoomsAtom } from '../matrix/state/roomList';
import { parseRecallQuery } from '../search/recallIndex';
import { projectMessageSearchPage, projectSearchPages } from '../search/useMessageSearch';
import {
  captureCacheStoreWriteLease,
  recordAllThreadsRemovals,
} from '../event-store/cache/eventRepository';
import { recallTargetKey } from '../search/recallSources';
import { CommandPalette } from './CommandPalette';
import { buildCommandPaletteThreadItems } from './commandPaletteThreadItems';
import type { CommandPaletteSource } from './commandPaletteItems';
import { hasEncryptedRooms, useCommandPaletteMessages } from './useCommandPaletteMessages';

type PendingSearch = {
  term: string;
  signal?: AbortSignal;
  resolve: (response: ISearchResponse) => void;
  reject: (error: Error) => void;
};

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
      if (event instanceof MatrixEvent) return event;
      return event ? { isRedacted: () => false, ...event } : undefined;
    },
    getThread: (_id: string): Thread | undefined => undefined,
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
const matrix = vi.hoisted(() => ({ override: undefined as MatrixClient | undefined }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => matrix.override ?? client,
}));
vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({ sessionId: 'test-session' }),
}));
vi.mock('../event-store/cache/db', async (original) => ({
  ...(await original<typeof import('../event-store/cache/db')>()),
  loadCachedThreadSummaries: vi.fn().mockResolvedValue(new Map()),
  saveCachedThreadSummaries: vi.fn().mockResolvedValue(undefined),
  saveCachedThreadSummary: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../search/useOpenSearchResult', async (original) => ({
  ...(await original<typeof import('../search/useOpenSearchResult')>()),
  useOpenSearchResult: () => openResult,
}));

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
const threadRelation = (rootId = '$root') => ({ rel_type: 'm.thread', event_id: rootId });
const titleContent = (summary: string, rootId = '$root') => ({
  msgtype: 'm.notice',
  body: summary,
  'io.mindroom.thread_summary': { version: 1, summary },
  'm.relates_to': threadRelation(rootId),
});
const titleHit = (id: string, body: string) => hitOf(id, body, titleContent(body));
const responseOf = (...results: ReturnType<typeof hitOf>[]) =>
  ({
    search_categories: { room_events: { highlights: ['walrus'], count: results.length, results } },
  }) as unknown as ISearchResponse;
const responseWith = (eventId: string, body: string) => responseOf(hitOf(eventId, body));

const store = createStore();
const makeEntry = (rootId: string, title?: string, rootPreviewText = '', eventTs?: number) =>
  ({
    key: getCrossRoomThreadIndexKey(ROOM, rootId),
    summaryText: title ?? rootPreviewText,
    rootPreviewText,
    threadRecord: {
      presentation: {
        rootPreviewText,
        summaryInfo: title ? { summaryText: title, eventTs } : undefined,
      },
    },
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

const searchHits = async (res: ISearchResponse, qc?: QueryClient, text = 'walrus') => {
  const hook = renderMessages(text, true, qc);
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () => pending.shift()?.resolve(res));
  return hook;
};

afterEach(() => {
  cleanup();
  matrix.override = undefined;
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
    setIndex([makeEntry('$root', 'Walrus launch plan')]);
    const newest = titleHit('$new', 'Walrus plan');
    const reply = hitOf('$said', 'walrus sighting', {
      'm.relates_to': threadRelation(),
    });
    const { result } = await searchHits(
      responseOf(newest, reply, titleHit('$old', 'Walrus sketch'))
    );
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

  it.each(['Budget approved', 'Blue spark ordinary'])(
    'keeps the draft and carries the effective notice revision when plan becomes %s',
    async (ordinary) => {
      const draft = titleHit('$draft', 'Blue spark draft');
      const plan = titleHit('$plan', 'Blue spark plan');
      const planTs = ++plan.result.origin_server_ts;
      const clear = { eventId: '$plan', replacingEventId: '$ordinary', eventTs: planTs + 1 };
      const edited = hitOf('$plan', 'Blue spark plan', plan.result.content, {
        'm.relations': {
          'm.replace': {
            event_id: clear.replacingEventId,
            sender: plan.result.sender,
            origin_server_ts: clear.eventTs,
            content: { 'm.new_content': { msgtype: 'm.text', body: ordinary } },
          },
        },
      });
      edited.result.origin_server_ts = planTs;
      const stale = makeEntry('$root', 'Blue spark plan', '', planTs);
      const summary = stale.threadRecord.presentation.summaryInfo!;
      Object.assign(summary, { eventId: plan.result.event_id });
      setIndex([stale]);
      const term = '"blue spark"';
      const response = responseOf(edited, draft);
      const showOrdinary = ordinary.startsWith('Blue');
      const page = projectMessageSearchPage(response.search_categories.room_events);
      const projected = projectSearchPages([page], parseRecallQuery(term), () => null, undefined, {
        localTitle: () => summary,
      });
      expect(
        projected.pages[0]?.groups[0]?.items.map(({ event, threadSummary }) => [
          event.event_id,
          threadSummary?.summaryText,
        ])
      ).toEqual([...(showOrdinary ? [['$plan', undefined]] : []), ['$draft', 'Blue spark draft']]);
      const { result } = await searchHits(response, undefined, term);
      await waitFor(() => expect(result.current.status).toBe('done'));
      const key = recallTargetKey('title', ROOM, '$root');
      expect(result.current.items.map(({ snippet }) => snippet)).toEqual([
        ...(showOrdinary ? [ordinary] : []),
        'Blue spark draft',
      ]);
      expect(result.current.titleRevisions?.get(key)).toContainEqual(clear);
      const direct = result.current.items.find(({ id }) => id === key);
      direct?.onSelect();
      expect(openResult).toHaveBeenCalledExactlyOnceWith(
        ROOM,
        { mainEventId: '$draft', threadRootId: '$root', threadTitle: true },
        { authorize: expect.any(Function) }
      );
      expect(client.fetchRoomEvent).not.toHaveBeenCalled();
    }
  );

  it('selects the newest of two eligible title hits without local summary evidence', async () => {
    const old = titleHit('$old', 'Blue spark draft');
    const newest = titleHit('$new', 'Blue spark approved');
    newest.result.origin_server_ts++;
    const { result } = await searchHits(responseOf(old, newest), undefined, '"blue spark"');
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.items.map(({ snippet, timestamp }) => [snippet, timestamp])).toEqual([
      ['Blue spark approved', old.result.origin_server_ts],
    ]);
  });

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    'shares standalone title edits only from the original sender (%s; fetched: %s)',
    async (same, fetched) => {
      const notice = titleHit('$notice', 'Walrus plan');
      const reply = hitOf('$reply', 'Walrus reply', {
        'm.relates_to': threadRelation(),
      });
      const edit = hitOf('$edit', '* Walrus updated', {
        'm.new_content': titleContent('Walrus updated'),
        'm.relates_to': { rel_type: 'm.replace', event_id: '$notice' },
      });
      edit.result.origin_server_ts++;
      if (!same) edit.result.sender = '@bob:example.org';
      if (fetched) {
        setIndex([makeEntry('$root')], [['$notice', '$root']]);
        storeThreadSummaryInState('test-session', ROOM, '$root', {
          summaryText: 'Walrus plan',
          eventId: '$notice',
          eventTs: notice.result.origin_server_ts,
        });
        client.fetchRoomEvent.mockResolvedValueOnce(notice.result);
      } else
        roomEvents.set(`${ROOM}:$notice`, {
          getWireContent: () => notice.result.content,
          getSender: () => notice.result.sender,
        });
      const { result } = await searchHits(
        fetched ? responseOf(reply, edit) : responseOf(notice, reply, edit)
      );
      if (fetched)
        await waitFor(() =>
          expect(client.fetchRoomEvent).toHaveBeenCalledExactlyOnceWith(ROOM, '$notice')
        );
      await waitFor(() => expect(result.current.status).toBe('done'));
      const expected = same ? 'Walrus updated' : 'Walrus plan';
      await waitFor(() =>
        expect(
          result.current.items.find(({ id }) => id === recallTargetKey('title', ROOM, '$root'))
            ?.snippet
        ).toBe(expected)
      );
      expect(
        result.current.items.find(({ id }) => id === recallTargetKey('message', ROOM, '$reply'))
          ?.threadName
      ).toBe(expected);
    }
  );

  it.each(['blue spark', 'blue sparkle'])(
    'matches and ranks a title now named %s',
    async (name) => {
      setIndex([makeEntry('$root', name)]);
      const title = titleHit('$old', name === 'blue spark' ? 'Blue glass' : 'Blue spark');
      const { result } = await searchHits(responseOf(title), undefined, '"blue spark"');
      await waitFor(() => expect(result.current.status).toBe('done'));
      expect(result.current.items.map(({ snippet }) => snippet)).toEqual(
        name === 'blue spark' ? [name] : []
      );
    }
  );

  it.each([false, true])('uses the server rename when it is newer (%s)', async (newer) => {
    const title = titleHit('$rename', 'Blue spark');
    storeThreadSummaryInState('test-session', ROOM, '$root', {
      summaryText: 'Blue glass',
      eventId: '$known',
      eventTs: title.result.origin_server_ts + (newer ? -1 : 1),
    });
    const { result } = await searchHits(responseOf(title), undefined, '"blue spark"');
    await waitFor(() => expect(result.current.status).toBe('done'));
    expect(result.current.items.map(({ snippet }) => snippet)).toEqual(newer ? ['Blue spark'] : []);
  });

  it.each([
    ['Blue spark', 'Blue spark', 'New harbor', []],
    ['"Blue spark"', 'Blue spark', 'New harbor', []],
    ['"New harbor"', 'Blue spark', 'New harbor', ['New harbor']],
    ['roadmap', 'Roadmap draft', 'Roadmaps approved', ['Roadmaps approved']],
    ['roadmap', 'Roadmap draft', 'Budget approved', []],
    ['"resume"', 'Resume', 'Résumé', ['Résumé']],
  ] as const)(
    'matches %s against the newest title revision',
    async (query, original, updated, expected) => {
      const title = titleHit('$notice', original);
      if (query === 'roadmap')
        setIndex([makeEntry('$root', original, '', title.result.origin_server_ts)]);
      else
        storeThreadSummaryInState('test-session', ROOM, '$root', {
          summaryText: 'Old harbor',
          eventId: '$known',
          eventTs: title.result.origin_server_ts + 1,
        });
      const editId = `$edit-${updated}`;
      const edited = hitOf('$notice', original, title.result.content, {
        'm.relations': {
          'm.replace': {
            event_id: editId,
            sender: title.result.sender,
            origin_server_ts: title.result.origin_server_ts + 2,
            content: { 'm.new_content': titleContent(updated) },
          },
        },
      });
      const { result } = await searchHits(responseOf(edited), undefined, query);
      await waitFor(() => expect(result.current.status).toBe('done'));
      expect(result.current.items.map(({ snippet }) => snippet)).toEqual(expected);
      expect(result.current.titles?.get(recallTargetKey('title', ROOM, '$root'))?.summaryText).toBe(
        updated
      );
      if (query === '"New harbor"') {
        result.current.items[0]?.onSelect();
        expect(openResult).toHaveBeenCalledWith(
          ROOM,
          { mainEventId: '$notice', threadRootId: '$root', threadTitle: true },
          { authorize: expect.any(Function) }
        );
        const authorize = openResult.mock.lastCall?.[2].authorize as () => boolean;
        expect(authorize()).toBe(true);
        act(() => recordRedaction(editId));
        expect(authorize()).toBe(false);
      }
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
    first.result.current.items[0]?.onSelect();
    expect(openResult).toHaveBeenCalledWith(
      ROOM,
      { mainEventId: '$repA', threadRootId: '$rA' },
      { authorize: expect.any(Function) }
    );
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
    result.current.items[1]?.onSelect();
    expect(openResult).toHaveBeenCalledWith(
      ROOM,
      { mainEventId: '$rU', threadRootId: '$rU' },
      { authorize: expect.any(Function) }
    );
  });

  it.each([
    [undefined, ''],
    [{ msgtype: 'm.text', body: 'Plan the harbor exhibit.' }, 'Plan the harbor exhibit.'],
    [{ msgtype: 'm.file', body: 'notes.txt', url: 'mxc://example.org/file' }, 'notes.txt'],
  ] as const)(
    'uses only the unloaded root preview after a title is withdrawn: %j',
    async (content, preview) => {
      const title = 'Invoices plan';
      const edited = hitOf('$notice', title, titleContent(title), {
        'm.relations': {
          'm.replace': {
            event_id: '$ordinary-edit',
            sender: '@alice:example.org',
            origin_server_ts: 1_700_000_000_001,
            content: { 'm.new_content': { msgtype: 'm.text', body: 'Invoices are ready' } },
          },
        },
      });
      const indexRoom = new Room(
        ROOM,
        createClient({ baseUrl: 'https://example.org' }),
        '@me:example.org'
      );
      const entry = buildCrossRoomThreadIndexEntry({
        room: indexRoom,
        threadRootId: '$root',
        threadRootEvent: content
          ? new MatrixEvent(hitOf('$root', content.body, content).result)
          : null,
        summaryInfo: {
          eventId: '$notice',
          eventTs: edited.result.origin_server_ts,
          summaryText: title,
        },
        evidence: {},
      });
      expect(entry?.threadRecord.presentation.summaryInfo?.summaryText).toBe(title);
      expect(entry?.threadRecord.presentation.rootPreviewText).toBe(content ? preview : undefined);
      // The SDK status preview may fall back to the summary; the search breadcrumb must not.
      expect(entry?.rootPreviewText).toBe(content ? preview : title);
      setIndex([entry!]);
      expect(client.getRoom(ROOM).findEventById('$root')).toBeUndefined();
      const reply = hitOf('$reply', 'Invoices were sent', { 'm.relates_to': threadRelation() });
      const { result } = await searchHits(responseOf(edited, reply), undefined, 'invoices');
      await waitFor(() => expect(result.current.status).toBe('done'));
      expect(result.current.titles?.size).toBe(0);
      expect(
        result.current.items.map(({ id, snippet, threadName }) => [id, snippet, threadName])
      ).toEqual([
        [recallTargetKey('message', ROOM, '$notice'), 'Invoices are ready', preview],
        [recallTargetKey('message', ROOM, '$reply'), 'Invoices were sent', preview],
      ]);
      result.current.items[0]?.onSelect();
      result.current.items[1]?.onSelect();
      expect(openResult.mock.calls.map(([, target]) => target)).toEqual([
        { mainEventId: '$notice', threadRootId: '$root' },
        { mainEventId: '$reply', threadRootId: '$root' },
      ]);
      expect(client.fetchRoomEvent).not.toHaveBeenCalled();
    }
  );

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

  it('carries display evidence from the loaded root bundle of a reply-only page', async () => {
    const rootId = '$sdk-bundle-root';
    const reply = hitOf('$sdk-bundle-reply', 'walrus reply', {
      'm.relates_to': threadRelation(rootId),
    });
    const title = hitOf('$sdk-bundle-title', 'Approved', titleContent('Approved', rootId)).result;
    const root = hitOf(
      rootId,
      'Unread root',
      {},
      {
        'm.relations': { 'm.thread': { 'io.mindroom.title': title } },
      }
    ).result;
    roomEvents.set(`${ROOM}:${rootId}`, new MatrixEvent(root));
    const { result } = await searchHits(responseOf(reply));
    await waitFor(() =>
      expect(result.current.items).toMatchObject([
        {
          id: recallTargetKey('message', ROOM, reply.result.event_id),
          threadName: 'Approved',
          threadTitleKey: recallTargetKey('title', ROOM, rootId),
          titleInfo: {
            eventId: title.event_id,
            eventTs: title.origin_server_ts,
            summaryText: 'Approved',
          },
        },
      ])
    );
    expect(result.current.titles?.size).toBe(0);
    expect(client.fetchRoomEvent).not.toHaveBeenCalled();
  });

  it('shares a newer root bundle and restores its title when only the edit is removed', async () => {
    const reply = hitOf('$repB', 'walrus reply', {
      'm.relates_to': { rel_type: 'm.thread', event_id: '$rB' },
    });
    const title = hitOf('$sumB', 'Bundled title', titleContent('Bundled title', '$rB')).result;
    const edit = hitOf('$bundleEdit', '* Updated title', {
      'm.relates_to': { rel_type: 'm.replace', event_id: title.event_id },
      'm.new_content': titleContent('Updated title', '$rB'),
    }).result;
    edit.origin_server_ts++;
    const root = hitOf('$rB', 'walrus root', undefined, {
      'm.relations': {
        'm.thread': {
          'io.mindroom.title': { ...title, unsigned: { 'm.relations': { 'm.replace': edit } } },
        },
      },
    });
    storeThreadSummaryInState('test-session', ROOM, '$rB', {
      summaryText: 'Old cached title',
      eventTs: 1000,
    });
    const { result } = await searchHits(responseOf(reply, root));
    const names = () => result.current.items.map(({ threadName }) => threadName);
    await waitFor(() => expect(names()).toEqual(['Updated title', 'Updated title']));
    act(() => recordRedaction(edit.event_id));
    expect(names()).toEqual(['Bundled title', 'Bundled title']);
  });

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
    row.onSelect();
    return openResult.mock.lastCall?.[2].authorize as () => boolean;
  });
  expect(checks.map((authorize) => authorize())).toEqual([true, true]);
  act(() => recordRedaction(rootId));
  expect(ids()).toEqual([replyId]);
  expect(checks.map((authorize) => authorize())).toEqual([false, true]);
});

it.each([
  ['all', 'root', 'title only'],
  ['all', 'root', 'room match'],
  ['all', 'root', 'title only with replies'],
  ['all', 'root', 'recent'],
  ['all', 'root', 'unloaded recent with reply'],
  ['all', 'root', 'unloaded recent'],
  ['all', 'root', 'unloaded recent transition'],
  ['threads', 'root', 'unloaded recent'],
  ['threads', 'root', 'unloaded current recent'],
  ['threads', 'root', 'empty recent'],
  ['all', 'root', 'unloaded room match'],
  ['all', 'root', 'unloaded recent title only'],
  ['messages', 'root', 'title only'],
  ['messages', 'notice', 'title only'],
  ['messages', 'edit', 'title only'],
] as const)(
  'keeps the rendered %s reply without resurrecting its indexed title after removing %s (%s)',
  async (tab, removed, match) => {
    const rootId = `$indexed-root-${tab}-${removed}-${match.replace(' ', '-')}`;
    const noticeId = `${rootId}-notice`;
    const editId = `${rootId}-edit`;
    const room = new Room(
      ROOM,
      createClient({ baseUrl: 'https://example.org' }),
      '@me:example.org'
    );
    const genericOnly = match === 'unloaded recent title only';
    const title = genericOnly ? 'Walrus thread plan' : 'Walrus indexed title';
    const hasRecent = match.includes('recent');
    const transition = match === 'unloaded recent transition';
    const hasRoomMatch =
      match.includes('room match') || match === 'unloaded recent with reply' || transition;
    const unindexed = match.startsWith('unloaded recent') && !hasRoomMatch && !genericOnly;
    const hasReplies = ['room match', 'title only with replies', 'recent'].includes(match);
    const survive = [
      'room match',
      'recent',
      'unloaded recent with reply',
      'unloaded recent',
      'unloaded recent transition',
      'unloaded current recent',
    ].includes(match);
    room.updateMyMembership('join');
    const query = genericOnly ? 'thread' : !hasRecent || hasRoomMatch ? 'walrus' : '';
    const onOpenThread = vi.fn();
    const onOpenRecentThread = vi.fn();
    if (hasRoomMatch) room.name = 'Walrus workshop';
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: rootId,
      threadRootEvent: new MatrixEvent(hitOf(rootId, 'Cached original context').result),
      evidence: {},
      summaryInfo: { eventId: noticeId, replacingEventId: editId, eventTs: 2, summaryText: title },
    })!;
    const index = unindexed ? [] : [entry];
    setIndex(index);
    const threads = buildCommandPaletteThreadItems({
      index: new Map(index.map((row) => [row.key, row])),
      visits: hasRecent
        ? [{ roomId: ROOM, threadId: rootId, openedAt: 1, summaryText: title }]
        : [],
      getRoom: () => room,
      isVisible: () => true,
      onOpenThread,
      onOpenRecentThread,
      ...(match === 'unloaded current recent' && {
        selectedRoomId: ROOM,
        selectedThreadId: rootId,
      }),
      t: ((text: string) => text) as Parameters<typeof buildCommandPaletteThreadItems>[0]['t'],
    });
    expect(threads[0]?.summaryText).toBe(title);
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ROOM] });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const source: CommandPaletteSource = {
      actions: [],
      commands: [],
      rooms: [],
      threads,
      pages: {} as CommandPaletteSource['pages'],
      getUsers: () => [],
    };
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    try {
      const renderPalette = () => (
        <Provider store={store}>
          <QueryClientProvider client={queryClient}>
            <DestinationTestProvider navigate={navigate}>
              <CommandPalette
                initialTab={tab}
                initialQuery={query}
                requestClose={vi.fn()}
                source={source}
                useMessages={useCommandPaletteMessages}
                usePeople={() => ({ status: 'idle', items: [] })}
                useRecall={
                  transition ? (parsed) => ({ items: [], ready: parsed.text === query }) : undefined
                }
              />
            </DestinationTestProvider>
          </QueryClientProvider>
        </Provider>
      );
      const view = render(renderPalette());
      const reply = hitOf('$reply', 'Walrus ordinary reply', {
        'm.relates_to': threadRelation(rootId),
      });
      const option =
        query &&
        (await (async () => {
          await waitFor(() => expect(pending).toHaveLength(1));
          await act(async () => pending.shift()?.resolve(responseOf(reply)));
          return view.findByRole('option', { name: /Walrus ordinary reply/ });
        })());
      if (option) expect(option.textContent).toContain(title);
      const titleRow = () => view.queryByRole('option', { name: (name) => name.startsWith(title) });
      if (tab !== 'messages') expect(titleRow()).toBeTruthy();
      if (transition) {
        fireEvent.change(view.getByRole('combobox'), { target: { value: 'unsettled query' } });
        expect(titleRow()).toBeTruthy();
        fireEvent.keyDown(view.getByRole('combobox'), { key: 'Enter' });
        expect(onOpenRecentThread).not.toHaveBeenCalled();
      }
      act(() => {
        if (hasReplies || match === 'empty recent') {
          const root = new MatrixEvent({
            ...hitOf(rootId, '').result,
            unsigned: {
              redacted_because: {
                ...hitOf('$root-redaction', '').result,
                type: 'm.room.redaction',
                unsigned: {},
              },
            },
          });
          const threadReply = new MatrixEvent(reply.result);
          threadReply.setThreadId(rootId);
          roomEvents.set(`${ROOM}:${rootId}`, root);
          if (hasReplies)
            vi.spyOn(client.getRoom(ROOM), 'getThread').mockReturnValue({
              rootEvent: root,
              room,
              events: [threadReply],
              length: 1,
            } as Thread);
        }
        recordRedaction({ root: rootId, notice: noticeId, edit: editId }[removed]);
      });
      if (transition) {
        expect(titleRow()).toBeNull();
        fireEvent.change(view.getByRole('combobox'), { target: { value: '' } });
      }
      if (survive) {
        const quick = view.getByRole('option', { name: /^Thread/ });
        expect(quick.textContent).not.toContain('Cached original context');
        expect(quick.textContent).not.toContain(title);
        fireEvent.click(quick);
        expect(hasRecent ? onOpenRecentThread : onOpenThread).toHaveBeenCalledExactlyOnceWith(
          ROOM,
          rootId
        );
        expect(hasRecent ? onOpenThread : onOpenRecentThread).not.toHaveBeenCalled();
      } else expect(view.queryByRole('option', { name: /^Thread/ })).toBeNull();
      if (removed === 'root') expect(titleRow()).toBeNull();
      expect(client.search).toHaveBeenCalledTimes(query ? 1 : 0);
      expect(client.fetchRoomEvent).not.toHaveBeenCalled();
      if (!option || transition) return;
      expect(option.textContent).not.toContain(title);
      if (removed === 'root') {
        expect(option.textContent).not.toContain('Cached original context');
        expect(option.textContent).toContain('Thread');
      } else expect(option.textContent).toContain('Cached original context');
      expect(option.textContent).toContain('Walrus ordinary reply');
      if (!survive) {
        fireEvent.click(option);
        expect(openResult).toHaveBeenCalledExactlyOnceWith(
          ROOM,
          { mainEventId: '$reply', threadRootId: rootId },
          { authorize: expect.any(Function) }
        );
        expect((openResult.mock.lastCall?.[2].authorize as () => boolean)()).toBe(true);
      }
      expect(client.fetchRoomEvent).not.toHaveBeenCalled();
    } finally {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  }
);

it.each(['direct', 'old phrase', 'new phrase', 'withdrawn'] as const)(
  'refreshes the mounted search evidence and reply after a synced title edit (%s)',
  async (kind) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: client.getUserId() });
    const room = new Room(ROOM, mx, client.getUserId());
    vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
    vi.spyOn(room, 'membersLoaded').mockReturnValue(true);
    const search = vi.spyOn(mx, 'search').mockImplementation(client.search);
    const fetch = vi
      .spyOn(mx, 'fetchRoomEvent')
      .mockRejectedValue(new Error('Unexpected event fetch'));
    mx.store.storeRoom(room);
    matrix.override = mx;
    const stop = keepSyncedEdits(mx);
    try {
      const root = `$breadcrumb-sync-root-${kind}`;
      const phrase = kind === 'new phrase' ? 'Budget approved' : 'Purple lantern';
      const title = hitOf(
        '$breadcrumb-sync-title',
        'Purple lantern draft',
        titleContent('Purple lantern draft', root)
      );
      const reply = hitOf('$breadcrumb-sync-reply', `${phrase} checklist`, {
        'm.relates_to': threadRelation(root),
      });
      const edit = hitOf('$breadcrumb-sync-edit', '* Budget approved', {
        'm.new_content':
          kind === 'withdrawn'
            ? { msgtype: 'm.text', body: 'Budget approved' }
            : titleContent('Budget approved', root),
        'm.relates_to': { rel_type: 'm.replace', event_id: title.result.event_id },
      });
      edit.result.origin_server_ts += 1;
      const rootHit = hitOf(
        root,
        `${phrase} original context`,
        {},
        {
          'm.relations': { 'm.thread': { 'io.mindroom.title': title.result } },
        }
      );
      const titleKey = recallTargetKey('title', ROOM, root);
      if (kind === 'withdrawn')
        storeThreadSummaryInState('test-session', ROOM, root, {
          eventId: '$earlier-bundled-alt',
          eventTs: 1,
          summaryText: 'Earlier plan',
        });
      const earlier = hitOf(
        '$earlier-bundled-hit',
        'Purple lantern plan',
        titleContent('Purple lantern plan', root)
      );
      earlier.result.origin_server_ts -= 1;
      const results =
        kind === 'direct'
          ? [title, reply]
          : kind === 'withdrawn'
            ? [rootHit, reply]
            : [rootHit, reply, earlier];
      const { result } = await searchHits(
        responseOf(...results),
        undefined,
        `"${phrase.toLowerCase()}"`
      );
      const id = recallTargetKey('message', ROOM, reply.result.event_id);
      const breadcrumb = () => result.current.items.find((row) => row.id === id);
      await waitFor(() => expect(result.current.items).toHaveLength(kind === 'old phrase' ? 3 : 2));
      expect(breadcrumb()?.threadName).toBe('Purple lantern draft');
      expect(room.findEventById(title.result.event_id)).toBeUndefined();

      act(() => {
        mx.emit(ClientEvent.Event, new MatrixEvent(edit.result));
      });

      expect(result.current.items.map((row) => row.id)).toEqual(
        kind === 'direct'
          ? [id]
          : [
              recallTargetKey('message', ROOM, root),
              id,
              ...(kind === 'new phrase' ? [titleKey] : []),
            ]
      );
      const currentTitle = kind === 'withdrawn' ? 'Earlier plan' : 'Budget approved';
      expect(breadcrumb()?.threadName).toBe(currentTitle);
      if (kind !== 'direct')
        expect(result.current.titles?.get(titleKey)?.summaryText).toBe(currentTitle);
      expect(breadcrumb()?.snippet).toBe(`${phrase} checklist`);
      if (kind === 'withdrawn') {
        act(() => recordRedaction(edit.result.event_id));
        expect(breadcrumb()?.threadName).toBe('Purple lantern draft');
      }
      breadcrumb()?.onSelect();
      expect(openResult).toHaveBeenCalledExactlyOnceWith(
        ROOM,
        { mainEventId: reply.result.event_id, threadRootId: root },
        { authorize: expect.any(Function) }
      );
      expect(search).toHaveBeenCalledOnce();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  }
);

it.each(['accepted', 'different sender', 'redacted', 'only direct notice'] as const)(
  'keeps the earlier direct title and clears a stale downloaded breadcrumb only for an accepted bundled withdrawal (%s)',
  async (status) => {
    const rootId = `$bundled-withdrawal-${status}`;
    const onlyDirect = status === 'only direct notice';
    const staleTitle = onlyDirect ? 'Purple lantern draft' : 'Budget draft';
    const stale = hitOf('$bundle-stale', staleTitle, titleContent(staleTitle, rootId)).result;
    const edit = hitOf(`$bundle-withdrawal-edit-${status}`, '* Budget approved', {
      'm.relates_to': { rel_type: 'm.replace', event_id: stale.event_id },
      'm.new_content': { msgtype: 'm.text', body: 'Budget approved' },
    }).result;
    edit.origin_server_ts++;
    if (status === 'different sender') edit.sender = '@other:example.org';
    if (status === 'redacted') recordRedaction(edit.event_id);
    const root = hitOf(
      rootId,
      'Purple lantern context',
      {},
      {
        'm.relations': {
          'm.thread': {
            'io.mindroom.title': { ...stale, unsigned: { 'm.relations': { 'm.replace': edit } } },
          },
        },
      }
    );
    const earlier = hitOf(
      '$bundle-earlier',
      'Purple lantern plan',
      titleContent('Purple lantern plan', rootId)
    );
    earlier.result.origin_server_ts--;
    const downloaded = {
      kind: 'message' as const,
      id: recallTargetKey('message', ROOM, '$bundle-downloaded-reply'),
      threadTitleKey: recallTargetKey('title', ROOM, rootId),
      threadName: staleTitle,
      titleInfo: {
        eventId: stale.event_id,
        eventTs: stale.origin_server_ts,
        summaryText: staleTitle,
      },
      senderName: 'Alice',
      roomName: 'Ops',
      snippet: 'Purple lantern checklist',
      timestamp: stale.origin_server_ts,
      ranges: [],
      openRecall: vi.fn(async () => false),
    };
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    });
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ROOM] });
    try {
      const view = render(
        <Provider store={store}>
          <QueryClientProvider client={new QueryClient()}>
            <DestinationTestProvider navigate={navigate}>
              <CommandPalette
                initialTab="messages"
                initialQuery={'"purple lantern"'}
                requestClose={vi.fn()}
                source={{
                  actions: [],
                  commands: [],
                  rooms: [],
                  threads: [],
                  pages: {} as CommandPaletteSource['pages'],
                  getUsers: () => [],
                }}
                useMessages={useCommandPaletteMessages}
                usePeople={() => ({ status: 'idle', items: [] })}
                useRecall={() => ({ ready: true, items: onlyDirect ? [] : [downloaded] })}
              />
            </DestinationTestProvider>
          </QueryClientProvider>
        </Provider>
      );
      await waitFor(() => expect(pending).toHaveLength(1));
      const ordinary = hitOf('$bundled-withdrawal-reply', downloaded.snippet, {
        'm.relates_to': threadRelation(rootId),
      });
      await act(async () =>
        pending
          .shift()
          ?.resolve(
            onlyDirect
              ? responseOf({ ...earlier, result: stale }, root, ordinary)
              : responseOf(root, earlier)
          )
      );
      await view.findByRole('option', { name: /Purple lantern context/ });
      const reply = view.getByRole('option', { name: /Purple lantern checklist/ });
      const directTitle = view
        .getAllByRole('option')
        .find((row) => row.dataset.itemId === downloaded.threadTitleKey);
      if (onlyDirect) {
        expect(directTitle).toBeUndefined();
        expect(reply.textContent).not.toContain(staleTitle);
        fireEvent.click(reply);
        expect(openResult).toHaveBeenCalledExactlyOnceWith(
          ROOM,
          { mainEventId: ordinary.result.event_id, threadRootId: rootId },
          { authorize: expect.any(Function) }
        );
      } else if (status === 'accepted') {
        expect(directTitle?.textContent).toContain('Purple lantern plan');
        expect(reply.textContent).toContain('Purple lantern plan');
        expect(reply.textContent).not.toContain(staleTitle);
        fireEvent.click(reply);
        expect(downloaded.openRecall).toHaveBeenCalledOnce();
        fireEvent.click(directTitle!);
        expect(openResult).toHaveBeenCalledExactlyOnceWith(
          ROOM,
          { mainEventId: earlier.result.event_id, threadRootId: rootId, threadTitle: true },
          { authorize: expect.any(Function) }
        );
        expect((openResult.mock.lastCall?.[2].authorize as () => boolean)()).toBe(true);
      } else {
        expect(directTitle).toBeUndefined();
        expect(reply.textContent).toContain(staleTitle);
      }
      expect(client.search).toHaveBeenCalledOnce();
      expect(client.fetchRoomEvent).not.toHaveBeenCalled();
    } finally {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', descriptor);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  }
);

it('shares a pending original lookup when the cold edit is selected', async () => {
  client.fetchRoomEvent.mockReturnValueOnce(new Promise<never>(() => {}));
  const edit = hitOf('$cold-edit', '* Walrus changed', {
    'm.new_content': { msgtype: 'm.text', body: 'Walrus changed' },
    'm.relates_to': { rel_type: 'm.replace', event_id: '$cold-original' },
  });
  const { result } = await searchHits(responseOf(edit));
  await waitFor(() => expect(client.fetchRoomEvent).toHaveBeenCalledOnce());
  openResult.mockImplementationOnce(
    (
      roomId: string,
      target: { mainEventId: string },
      options: {
        readOriginal?: (roomId: string, id: string) => Promise<unknown>;
      }
    ) => (options.readOriginal ?? client.fetchRoomEvent)(roomId, target.mainEventId)
  );
  result.current.items[0]?.onSelect();
  expect(openResult).toHaveBeenCalledOnce();
  expect(client.fetchRoomEvent).toHaveBeenCalledOnce();
});

it('selects a verified cold edit after it collapses into an earlier title result', async () => {
  const original = { ...titleHit('$unknown-title', 'Old plan').result, origin_server_ts: 1 };
  const edit = hitOf('$new-edit', '* Blue spark approved', {
    'm.new_content': titleContent('Blue spark approved'),
    'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
  });
  let finish!: (raw: typeof original) => void;
  client.fetchRoomEvent.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const { result } = await searchHits(
    responseOf(titleHit('$first-title', 'Blue spark draft'), edit),
    undefined,
    '"blue spark"'
  );
  await waitFor(() => expect(result.current.items).toHaveLength(2));
  openResult.mockImplementationOnce(async (roomId, target, { readOriginal, resolveTarget }) => {
    const found = await readOriginal(roomId, target.mainEventId);
    return resolveTarget(found);
  });
  const opened = result.current.items[1]?.openRecall?.();
  expect(client.fetchRoomEvent).toHaveBeenCalledOnce();
  // The fetched original also carries its bundled replacement, as real /event responses do.
  await act(async () =>
    finish({ ...original, unsigned: { 'm.relations': { 'm.replace': edit.result } } })
  );
  expect(await opened).toEqual({
    mainEventId: original.event_id,
    threadRootId: '$root',
    threadTitle: true,
  });
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  expect(result.current.items[0]?.id).toBe(recallTargetKey('title', ROOM, '$root'));
});

it.each([
  ['removed', false],
  ['retitled', false],
  ['retitled', true],
] as const)(
  'opens a visible root’s matching title until it is %s (direct hit: %s)',
  async (change, direct) => {
    const rootId = `$root-title-${change}-${direct}`;
    const title = hitOf(
      `$current-title-${change}-${direct}`,
      'Blue spark approved',
      titleContent('Blue spark approved', rootId)
    );
    const root = hitOf(
      rootId,
      'Blue spark launch checklist',
      {},
      {
        'm.relations': { 'm.thread': { 'io.mindroom.title': title.result } },
      }
    );
    const { result } = await searchHits(
      responseOf(...(direct ? [title, root] : [root])),
      undefined,
      '"blue spark"'
    );
    await waitFor(() => expect(result.current.status).toBe('done'));
    const id = recallTargetKey('title', ROOM, rootId);
    expect(result.current.items.map((row) => row.id)).toEqual([
      ...(direct ? [id] : []),
      recallTargetKey('message', ROOM, rootId),
    ]);
    const current = result.current.titles?.get(id);
    expect(current).toMatchObject({
      summaryText: 'Blue spark approved',
      openTitle: expect.any(Function),
    });
    openResult.mockImplementation((_roomId, _target, options) => options.authorize());
    try {
      const open = current!.openTitle!;
      expect(await open()).toBe(true);
      expect(openResult).toHaveBeenCalledWith(
        ROOM,
        { mainEventId: title.result.event_id, threadRootId: rootId, threadTitle: true },
        expect.anything()
      );
      act(() => {
        if (change === 'removed') recordRedaction(title.result.event_id);
        else
          storeThreadSummaryInState('test-session', ROOM, rootId, {
            eventId: '$retitled',
            eventTs: title.result.origin_server_ts + 1,
            summaryText: 'Blue spark after sync',
          });
      });
      expect(await open()).toBe(false);
    } finally {
      openResult.mockReset();
    }
  }
);

it('passes a root’s current title and direction controls to lexical projection', async () => {
  const title = titleHit('$direction-title', 'Blue \u200f spark approved');
  const root = hitOf(
    '$root',
    'Blue spark launch checklist',
    {},
    {
      'm.relations': { 'm.thread': { 'io.mindroom.title': title.result } },
    }
  );
  const { result } = await searchHits(responseOf(root), undefined, '"blue spark"');
  await waitFor(() => expect(result.current.status).toBe('done'));
  expect(result.current.titles?.get(recallTargetKey('title', ROOM, '$root'))).toMatchObject({
    summaryText: 'Blue \u200f spark approved',
    openTitle: expect.any(Function),
  });
});

it('isolates legacy grouped search pages and keeps prefix invalidation working', async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const legacyKey = [
    'mindroom-message-search',
    client.getUserId(),
    'walrus',
    SearchOrderBy.Recent,
    undefined,
    undefined,
  ];
  qc.setQueryData(legacyKey, {
    pages: [{ highlights: [], groups: [], hidden: 0 }],
    pageParams: [undefined],
  });
  const { result } = await searchHits(responseWith('$fresh-shape', 'Fresh walrus'), qc);
  await waitFor(() => expect(result.current.items[0]?.snippet).toBe('Fresh walrus'));
  void qc.invalidateQueries({ queryKey: ['mindroom-message-search'] });
  await waitFor(() => expect(pending).toHaveLength(1));
  await act(async () => pending.shift()?.resolve(responseWith('$refetched', 'Refetched walrus')));
  await waitFor(() => expect(result.current.items[0]?.snippet).toBe('Refetched walrus'));
  expect(qc.getQueryData(legacyKey)).toMatchObject({ pages: [{ groups: [] }] });
});

it('starts opening a server hit without waiting for the event fetch', async () => {
  openResult.mockReturnValueOnce(new Promise<boolean>(() => {}));
  const { result } = await searchHits(responseWith('$slow', 'Walrus reply'));
  await waitFor(() => expect(result.current.items).toHaveLength(1));
  const row = result.current.items[0]!;
  expect(row).toMatchObject({ onSelect: expect.any(Function) });
  expect(row).not.toHaveProperty('openRecall');
  expect(row.onSelect()).toBeUndefined();
  expect(openResult).toHaveBeenCalledWith(
    ROOM,
    { mainEventId: '$slow' },
    { authorize: expect.any(Function) }
  );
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
