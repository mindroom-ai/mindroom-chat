// @vitest-environment jsdom
import { useMemo, type ReactNode } from 'react';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useRecallRuntime } from '../search/RecallFeature';
import type { RecallEntry, RecallHistory } from '../search/recallHistory';
import { getHomeRoomPath } from '../routes/pathUtils';
import { parseRecallQuery, RecallIndex } from '../search/recallIndex';
import type { RecallMeaning } from '../search/recallMeaning';
import { recallTargetKey } from '../event-store/cache/keywordEntries';
import { recallPut } from '../search/recallText';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../threads/cross-room/crossRoomThreadIndex';
import { deferred } from '../threads/open/test-utils/deferred';
import { CommandPaletteList } from './CommandPaletteList';
import { useCommandPaletteRecall } from './useCommandPaletteRecall';

vi.mock('../search/RecallFeature', () => ({ useRecallRuntime: vi.fn() }));

afterEach(cleanup);

const ROOM = '!recall:example.test';
const ROOT = '$root';
const READER = '@reader:example.test';

const makeEntry = (
  kind: RecallEntry['kind'],
  eventId: string,
  text: string,
  roomId = ROOM
): RecallEntry => {
  const doc = {
    kind,
    roomId,
    eventId,
    threadRootId: ROOT,
    sender: '@writer:example.test',
    timestamp: 1,
    sourceIds: kind === 'title' ? [eventId, '$notice'] : [eventId],
    revision: eventId,
    encrypted: false,
    text,
  };
  return { ...doc, key: recallTargetKey(kind, roomId, eventId), stamp: eventId };
};

const reply = makeEntry('message', '$reply', 'The walrus was spotted near the pier.');
const root = makeEntry('message', ROOT, 'Notes from the harbor.');
const title = makeEntry('title', ROOT, 'Harbor sightings');

const renderRecall = (
  candidates: RecallEntry[],
  stale = new Set<RecallEntry>(),
  {
    query = 'walrus',
    hit = reply,
    warming = false,
    meaning,
    knownThread,
  }: {
    query?: string;
    hit?: RecallEntry;
    warming?: boolean;
    meaning?: RecallMeaning;
    knownThread?: 'sdk' | 'index';
  } = {}
) => {
  const mx = createClient({ baseUrl: 'https://example.test', userId: READER });
  const room = new Room(ROOM, mx, READER);
  room.name = 'Field notes';
  mx.store.storeRoom(room);
  const store = createStore();
  if (knownThread === 'index') {
    const key = getCrossRoomThreadIndexKey(ROOM, hit.eventId);
    store.set(crossRoomThreadIndexAtom, {
      ...emptyCrossRoomThreadIndexSnapshot(),
      entries: new Map([[key, { key, threadRootId: hit.eventId } as CrossRoomThreadIndexEntry]]),
    });
  }
  if (knownThread === 'sdk')
    room.createThread(
      hit.eventId,
      new MatrixEvent({
        event_id: hit.eventId,
        room_id: ROOM,
        sender: hit.sender,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: hit.text },
      }),
      [],
      false
    );
  const index = new RecallIndex();
  index.update([recallPut(hit)]);
  const entries = new Map([hit, ...candidates].map((entry) => [entry.key, entry]));
  const history: RecallHistory = {
    entries,
    search: async (query, titlesOnly) => {
      const result = await history.worker.send({ action: 'search', query, titlesOnly });
      if (result?.ranks && result.stamps) return { ranks: result.ranks, stamps: result.stamps };
      return undefined;
    },
    resolve: async (keys) =>
      new Map(keys.flatMap((key) => (entries.has(key) ? [[key, entries.get(key)!] as const] : []))),
    verify: async (candidates) => new Set([...candidates].filter(history.current)),
    revalidateMembership: async () => true,
    semanticRooms: () => [],
    semanticCandidates: async () => ({ entries: [], next: undefined }),
    current: (entry) => entries.get(entry.key) === entry && !stale.has(entry),
    semanticCurrent: (entry) => history.current(entry) && !entry.encrypted,
    coverage: () => ({
      rooms: 1,
      titles: 0,
      passages: 1,
      warming,
      partial: false,
      limited: false,
      missingKeys: false,
    }),
    worker: {
      send: async (work) => {
        const ranks = work.action === 'search' ? index.search(work.query, work.titlesOnly) : [];
        return { id: 1, ranks, stamps: new Map(ranks.map(({ key }) => [key, index.stamp(key)!])) };
      },
      stop: vi.fn(),
    },
    evidence: vi.fn(),
    stop: vi.fn(),
  };
  vi.mocked(useRecallRuntime).mockReturnValue({ runtime: { history, meaning }, revision: 0 });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter>
      <Provider store={store}>
        <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
      </Provider>
    </MemoryRouter>
  );
  const { result, rerender } = renderHook(
    (text) => ({
      recall: useCommandPaletteRecall(
        useMemo(() => parseRecallQuery(text), [text]),
        true,
        false
      ),
      location: useLocation(),
    }),
    { wrapper, initialProps: query }
  );
  const expectLabel = (threadName: string | undefined) =>
    expect(result.current.recall?.items).toMatchObject([
      { kind: 'message', snippet: hit.text, threadName },
    ]);
  const openReply = async (threadId: string | null = ROOT) => {
    const item = result.current.recall?.items[0];
    expect(item?.openRecall).toBeDefined();
    await act(async () => expect(await item?.openRecall?.()).toBe(true));
    expect(result.current.location.pathname).toBe(getHomeRoomPath(ROOM, hit.eventId));
    expect(new URLSearchParams(result.current.location.search).get('threadId')).toBe(threadId);
  };
  return {
    index,
    history,
    expectLabel,
    rerender: (text = query) => rerender(text),
    openReply,
    result,
  };
};

it('prioritizes partial history, then missing keys, then limited history', async () => {
  const { history, result, rerender } = renderRecall([]);
  const coverage = { ...history.coverage(), partial: true, missingKeys: true, limited: true };
  vi.spyOn(history, 'coverage').mockReturnValue(coverage);
  await act(async () => rerender());
  expect(result.current.recall?.note).toBe('recall.partial');
  coverage.partial = false;
  await act(async () => rerender());
  expect(result.current.recall?.note).toBe('recall.missingKeys');
  coverage.missingKeys = false;
  await act(async () => rerender());
  expect(result.current.recall?.note).toBe('recall.limited');
});

const filler = 'plonvek '.repeat(48);

describe('Related refresh', () => {
  const late = makeEntry('message', '$late-vector', 'Field notes on harbor currents.');
  const renderRelated = (query = 'walrus', hit = title) => {
    const scans: { signal: AbortSignal; finish: (...entries: RecallEntry[]) => void }[] = [];
    const meaning: RecallMeaning = {
      requestConnection: vi.fn(),
      ready: vi.fn(),
      failure: vi.fn(),
      put: vi.fn(),
      promote: vi.fn(),
      remove: vi.fn(),
      historyChanged: vi.fn(),
      stop: vi.fn(),
      status: () => ({ state: undefined, ready: true, count: 1, cacheLimited: false }),
      query: vi.fn(async () => Float32Array.of(1)),
      rank: (_, signal, publish) =>
        new Promise<void>((resolve, reject) =>
          scans.push({
            signal,
            finish: (...entries) => {
              Promise.resolve(
                publish(
                  entries.map(({ key }) => ({ key, start: 0 })),
                  new Map(entries.map((entry) => [entry.key, entry]))
                )
              ).then(resolve, reject);
            },
          })
        ),
    };
    const { history, result, rerender } = renderRecall([late], undefined, { hit, meaning, query });
    return {
      history,
      result,
      scans,
      query: meaning.query,
      rerender,
      ids: () => result.current.recall?.items.map(({ id }) => id),
      revise: async (revision: number) => {
        vi.mocked(useRecallRuntime).mockReturnValue({ runtime: { history, meaning }, revision });
        await act(async () => rerender());
      },
    };
  };
  const embedQuery = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps separate previews when a meaning hit shares a word with the query', async () => {
    const webcam = makeEntry(
      'message',
      '$webcam',
      `Webcam hangs after ten minutes. ${filler}Review the log.`
    );
    const { result, scans } = renderRelated('how do I stop the camera from freezing', webcam);
    await embedQuery();
    await act(async () => scans[0]?.finish(webcam));
    expect(result.current.recall?.items).toMatchObject([
      {
        id: webcam.key,
        recallRank: { tier: 1 },
        related: false,
        snippet: expect.stringMatching(/^….*Review the log\.$/),
      },
      {
        id: webcam.key,
        related: true,
        snippet: expect.stringMatching(/^Webcam hangs after ten minutes\./),
        ranges: [],
      },
    ]);
    const word = result.current.recall?.items[0];
    expect(
      word?.kind === 'message' && word.ranges?.map(([a, b]) => word.snippet.slice(a, b))
    ).toEqual(['the']);
  });

  it('publishes a slow scan and follows several revisions with exactly one more scan', async () => {
    const { ids, query, result, revise, scans } = renderRelated();
    await embedQuery();
    expect(scans).toHaveLength(1);
    await revise(1);
    await revise(2);
    await revise(3);
    expect(scans[0]?.signal.aborted).toBe(false);
    expect(scans).toHaveLength(1);

    await act(async () => scans[0]?.finish(title));
    expect(result.current.recall?.items).toMatchObject([
      { id: title.key, kind: 'thread', related: true },
    ]);
    expect(scans).toHaveLength(2);
    await act(async () => scans[1]?.finish(title, late));
    expect(ids()).toEqual([title.key, late.key]);
    await embedQuery();
    expect(scans).toHaveLength(2);
    expect(query).toHaveBeenCalledOnce();
  });

  it('aborts on a different query and ignores a late reply from the old scan', async () => {
    const { ids, rerender, scans } = renderRelated();
    await embedQuery();
    await act(async () => rerender('lighthouse'));
    expect(scans[0]?.signal.aborted).toBe(true);
    await embedQuery();
    expect(scans).toHaveLength(2);
    await act(async () => scans[1]?.finish(late));
    expect(ids()).toEqual([late.key]);
    await act(async () => scans[0]?.finish(title));
    expect(ids()).toEqual([late.key]);
  });

  it('keeps a current row the next scan omits below its new ranks, but drops it on removal', async () => {
    const { history, ids, revise, scans } = renderRelated();
    await embedQuery();
    await act(async () => scans[0]?.finish(title));
    expect(ids()).toEqual([title.key]);
    await revise(1);
    await act(async () => scans[1]?.finish(late));
    expect(ids()).toEqual([late.key, title.key]);

    history.entries.delete(title.key);
    await revise(2);
    expect(ids()).toEqual([late.key]);
  });
});

const expectExcerpt = async (
  result: ReturnType<typeof renderRecall>['result'],
  word: string,
  maxLead = 25
) => {
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  const { container } = render(
    <CommandPaletteList
      id="results"
      label="Results"
      sections={[{ id: 'messages', title: 'Messages', items: result.current.recall!.items }]}
      onSelect={vi.fn()}
      onHighlight={vi.fn()}
    />
  );
  const marks = [...container.querySelectorAll('mark')];
  expect(marks.map((mark) => mark.textContent)).toEqual(word.split('＿'));
  const mark = marks[0]!;
  const snippet = mark.parentElement!;
  const lead = document.createRange();
  lead.selectNodeContents(snippet);
  lead.setEndBefore(mark);
  expect(lead.toString().length).toBeLessThanOrEqual(maxLead);
  const text = snippet.textContent ?? '';
  // Under /u, a surrogate in a pair is not matched as a standalone code point.
  expect(/[\uD800-\uDFFF]/u.test(text)).toBe(false);
  return text;
};

it('keeps the section spinner on while indexing after a hit', async () => {
  const { result } = renderRecall([], undefined, { warming: true });
  expect(result.current.recall?.busy).toBe(true);
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  expect(result.current.recall?.busy).toBe(true);
});

it('settles an unanswered keyword search without carrying hits across queries', async () => {
  const { history, result, rerender } = renderRecall([]);
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  const send = vi.spyOn(history.worker, 'send').mockResolvedValueOnce(undefined);
  const resolve = vi.spyOn(history, 'resolve');

  await act(async () => rerender('lighthouse'));

  expect(send).toHaveBeenCalledOnce();
  expect(result.current.recall).toMatchObject({ ready: true, busy: false, items: [] });
  expect(resolve).not.toHaveBeenCalled();
});

it('stays busy until the first answer requested after warming', async () => {
  const { history, result, rerender } = renderRecall([], undefined, {
    query: 'lighthouse',
    warming: true,
  });
  await waitFor(() => expect(result.current.recall).toMatchObject({ ready: true, items: [] }));
  expect(result.current.recall?.busy).toBe(true);

  let finish!: () => void;
  const pending = new Promise<Awaited<ReturnType<typeof history.worker.send>>>((resolve) => {
    finish = () => resolve({ id: 2, ranks: [], stamps: new Map() });
  });
  const send = vi.spyOn(history.worker, 'send').mockReturnValueOnce(pending);
  vi.spyOn(history, 'coverage').mockReturnValue({ ...history.coverage(), warming: false });
  vi.mocked(useRecallRuntime).mockReturnValue({ runtime: { history }, revision: 1 });
  await act(async () => rerender());
  expect(send).toHaveBeenCalledOnce();
  expect(result.current.recall).toMatchObject({ ready: true, busy: true, items: [] });

  await act(async () => finish());
  expect(result.current.recall).toMatchObject({ ready: true, busy: false, items: [] });
  expect(send).toHaveBeenCalledOnce();
});

it('centers the excerpt on the accented match and highlights it as written', async () => {
  const hit = makeEntry('message', '$reply', `${filler}Zévrulik`);
  const { result, rerender } = renderRecall([], undefined, { query: 'zevrulik', hit });
  expect(await expectExcerpt(result, 'Zévrulik')).toMatch(/^…/);
  rerender('zévrulik');
  expect(await expectExcerpt(result, 'Zévrulik')).toMatch(/^…/);
});

it.each([
  ['京都旅行', `京都 春 ${'春の景色'.repeat(75)}京都旅行`],
  ['blue spark', `blue car ${filler}blue spark\u2014`],
])('keeps the whole %s phrase when a long link follows it', async (phrase, beforeLink) => {
  const hit = makeEntry('message', '$reply', `${beforeLink}https://example.org/${'a'.repeat(300)}`);
  const { result } = renderRecall([], undefined, { query: phrase, hit });
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  expect(result.current.recall?.items[0]).toMatchObject({
    kind: 'message',
    snippet: expect.stringContaining(phrase),
  });
});

it.each([
  {
    query: 'blue spark',
    body: `blue car ${filler}blue spark`,
    phrase: 'blue spark',
    lead: 21,
    marks: ['blue', 'spark'],
  },
  {
    query: '"blue spark"',
    body: `blue car ${filler}blue spark`,
    phrase: 'blue spark',
    lead: 21,
    marks: ['blue', 'spark'],
  },
  {
    query: 'wait, what',
    body: `wait a moment ${filler}wait, what`,
    phrase: 'wait, what',
    lead: 21,
    marks: ['wait', 'what'],
  },
  {
    query: 'AI研究',
    body: `AI notes ${filler}AI研究`,
    phrase: 'AI研究',
    lead: 21,
    marks: ['AI研究'],
  },
  {
    query: '京都旅行',
    body: `京都で${'春の景色を眺めた。'.repeat(40)}京都旅行`,
    phrase: '京都旅行',
    lead: 9,
    marks: ['京都旅行'],
  },
])(
  'shows the downloaded phrase for $query instead of an earlier single term',
  async ({ query, body, phrase, lead, marks }) => {
    const hit = makeEntry('message', '$reply', body);
    const { result } = renderRecall([], undefined, { query, hit });
    await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
    const row = result.current.recall?.items[0];
    expect(row?.kind).toBe('message');
    if (row?.kind !== 'message') return;
    expect(row.snippet).toContain(phrase);
    expect(row.snippet.indexOf(phrase)).toBeLessThanOrEqual(lead);
    expect(row.ranges?.map(([start, end]) => row.snippet.slice(start, end))).toEqual(marks);
  }
);

it('keeps the first word as the preview anchor when the phrase has punctuation not typed', async () => {
  const hit = makeEntry('message', '$reply', `blue car ${filler}blue, spark`);
  const { result } = renderRecall([], undefined, { query: 'blue spark', hit });
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  expect(result.current.recall?.items[0]).toMatchObject({
    snippet: expect.stringMatching(/^blue car /),
  });
});

it.each([
  {
    query: '数据库',
    word: '数据库',
    body: `${'请稍等片刻。'.repeat(48)}请检查数据库备份是否成功`,
    maxLead: 9,
  },
  {
    query: '手順',
    word: '手順',
    body: `${'詳細は後で知らせます。'.repeat(30)}再起動手順を確認してください`,
    maxLead: 9,
  },
  { query: 'zavren', word: 'zavren', body: `${'请稍等片刻。'.repeat(48)} zavren`, maxLead: 9 },
  {
    query: 'release_notes',
    word: 'ｒｅｌｅａｓｅ＿ｎｏｔｅｓ',
    body: `${filler}ｒｅｌｅａｓｅ＿ｎｏｔｅｓ`,
  },
  { query: 'cafe', word: 'café', body: `caféine ${filler}café` },
  { query: 'zevrulik', word: 'Ze\u0301vrulik', body: `${filler}Ze\u0301vrulik` },
  { query: 'zavren', word: 'zavren', body: `${filler}😀abcdefghijklmnopqr zavren` },
])(
  'shows the actual $word match near the front of the excerpt',
  async ({ query, word, body, maxLead }) => {
    const hit = makeEntry('message', '$reply', body);
    const { result } = renderRecall([], undefined, { query, hit });
    const snippet = await expectExcerpt(result, word, maxLead);
    expect(snippet).toMatch(/^…/);
  }
);

const beforeMatch = '请稍等片刻'.repeat(48);
const afterMatch = '请检查备份是否成功'.repeat(30).slice(0, 237);

it.each([
  {
    cut: 'leading punctuation',
    body: `${beforeMatch}。现在请检查这个预算是否正确`,
    snippet: '…。现在请检查这个预算是否正确',
  },
  {
    cut: 'trailing punctuation',
    body: `预算${afterMatch}。请确认`,
    snippet: `预算${afterMatch}…`,
  },
  {
    cut: 'a leading astral ideograph',
    body: `${beforeMatch}𠮷现在请检查这个预算是否正确`,
    snippet: '…𠮷现在请检查这个预算是否正确',
  },
  {
    cut: 'a trailing astral ideograph',
    body: `预算${afterMatch.slice(1)}𠮷请确认`,
    snippet: `预算${afterMatch.slice(1)}…`,
  },
])('keeps CJK context at $cut', async ({ body, snippet }) => {
  const hit = makeEntry('message', '$reply', body);
  const { result } = renderRecall([], undefined, { query: '预算', hit });
  expect(await expectExcerpt(result, '预算')).toBe(snippet);
});

const shortTitle = `${'请稍等片刻。'.repeat(20)}请检查数据库备份是否成功`;
it.each([
  {
    length: 'long',
    body: `${'请稍等片刻。'.repeat(48)}请检查数据库备份是否成功`,
    summaryText: '…稍等片刻。请检查数据库备份是否成功',
  },
  { length: 'short', body: shortTitle, summaryText: shortTitle },
])('keeps the match visible for a $length downloaded title', async ({ body, summaryText }) => {
  const hit = makeEntry('title', ROOT, body);
  const { result } = renderRecall([], undefined, { query: '数据库', hit });
  await waitFor(() => {
    expect(result.current.recall?.items).toMatchObject([{ kind: 'thread', summaryText }]);
  });
});

it('keeps a short excerpt and marks the match after a revealed direction control', async () => {
  const hit = makeEntry('message', '$reply', 'Ab\u202e cd café');
  const { result } = renderRecall([], undefined, { query: 'cafe', hit });
  expect(await expectExcerpt(result, 'café')).toBe('Ab<U+202E> cd café');
});

it('labels a reply-only hit with the bounded start of the admitted root when there is no summary', async () => {
  const longRoot = makeEntry('message', ROOT, `${root.text} ${'x'.repeat(300)} walrus`);
  const { expectLabel } = renderRecall([longRoot]);
  await waitFor(() => expectLabel(`${root.text}…`));
});

it('prefers a current title over the admitted root', async () => {
  const { expectLabel } = renderRecall([title, root]);
  await waitFor(() => expectLabel(title.text));
});

it.each([
  ['a titled root', [title], undefined, false, title.text, ROOT],
  ['an untitled SDK root', [], 'sdk', false, '', ROOT],
  ['an untitled indexed root', [], 'index', false, '', ROOT],
  ['an ordinary message', [], undefined, false, undefined, null],
  ['a message with only a stale title', [title], undefined, true, undefined, null],
] as const)(
  'uses the right label and open target for %s',
  async (_case, candidates, knownThread, staleTitle, label, target) => {
    const { expectLabel, openReply } = renderRecall(
      [...candidates],
      new Set(staleTitle ? [title] : []),
      {
        hit: { ...root, threadRootId: undefined },
        query: 'harbor',
        knownThread,
      }
    );
    await waitFor(() => expectLabel(label));
    await openReply(target);
  }
);

it('routes the reply when its root was not downloaded', async () => {
  const { expectLabel, openReply } = renderRecall([]);
  await waitFor(() => expectLabel(''));
  await openReply();
});

it.each([
  { activation: 'current', cancelled: false, removed: false },
  { activation: 'query changed', cancelled: true, removed: false },
  { activation: 'cancelled and removed', cancelled: true, removed: true },
  { activation: 'current but removed', cancelled: false, removed: true },
])('rechecks deferred selection admission when $activation', async ({ cancelled, removed }) => {
  const stale = new Set<RecallEntry>();
  const { history, result, rerender } = renderRecall([], stale);
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  const select = result.current.recall!.items[0]!.openRecall!;
  const before = result.current.location.pathname;
  const admission = deferred<boolean>();
  const revalidate = vi.spyOn(history, 'revalidateMembership').mockReturnValue(admission.promise);
  let current = true;
  const opening = select(() => current);
  expect(revalidate).toHaveBeenCalledOnce();
  expect(result.current.location.pathname).toBe(before);
  current = !cancelled;
  if (cancelled && !removed) await act(async () => rerender('lighthouse'));
  if (removed) stale.add(reply);
  const opened = !cancelled && !removed;
  await act(async () => {
    admission.resolve(true);
    expect(await opening).toBe(opened);
  });
  expect(result.current.location.pathname).toBe(
    opened ? getHomeRoomPath(ROOM, reply.eventId) : before
  );
  expect(result.current.recall?.note).toBe(
    !cancelled && removed ? 'recall.messageUnavailable' : undefined
  );
});

it('does not navigate or show an unavailable note after cancellation during winner verification', async () => {
  const { history, result } = renderRecall([]);
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  const select = result.current.recall!.items[0]!.openRecall!;
  const before = result.current.location.pathname;
  const verdict = deferred<Set<RecallEntry>>();
  const verify = vi.spyOn(history, 'verify').mockReturnValue(verdict.promise);
  let current = true;
  const opening = select(() => current);
  await vi.waitFor(() => expect(verify).toHaveBeenCalledExactlyOnceWith([reply]));
  current = false;
  await act(async () => {
    verdict.resolve(new Set([reply]));
    expect(await opening).toBe(false);
  });
  expect(result.current.location.pathname).toBe(before);
  expect(result.current.recall?.note).toBeUndefined();
});

it('drops stale context immediately without falling back to another room', async () => {
  const otherRoot = makeEntry('message', ROOT, 'Other room text', '!other:example.test');
  const stale = new Set<RecallEntry>();
  const { expectLabel, rerender, openReply } = renderRecall([title, root, otherRoot], stale);
  await waitFor(() => expectLabel(title.text));

  stale.add(title);
  rerender();
  expectLabel(root.text);

  stale.add(root);
  rerender();
  expectLabel('');
  await openReply();
});

it('retains an earlier rank until its current text stops matching', async () => {
  const { result, rerender, index, history } = renderRecall([]);
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  index.remove(reply.key);
  vi.mocked(useRecallRuntime).mockReturnValue({ runtime: { history }, revision: 1 });
  await act(async () => rerender());
  expect(result.current.recall?.items[0]?.id).toBe(reply.key);
  history.entries.set(reply.key, { ...reply, stamp: 'edit', text: 'A different message.' });
  vi.mocked(useRecallRuntime).mockReturnValue({ runtime: { history }, revision: 2 });
  rerender();
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(0));
});

it.each([
  ['interrupted', 'interrupted', true],
  ['missing', 'interrupted', false],
  ['interrupted', 'missing', false],
  ['wrong stamp', 'interrupted', false],
  ['interrupted', 'wrong timestamp', false],
  ['different rank', 'different rank', false],
] as const)(
  'after %s then %s hydration, retains only a confirmed previous winner',
  async (first, second, keep) => {
    const { result, rerender, index, history } = renderRecall([]);
    await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
    const newcomer = { ...reply, eventId: '$new', key: recallTargetKey('message', ROOM, '$new') };
    history.entries.set(newcomer.key, newcomer);
    const replacement = { ...reply, stamp: 'other revision' };
    index.update([
      recallPut(newcomer),
      ...(first === 'different rank' ? [recallPut(replacement)] : []),
    ]);
    let attempt = 0;
    vi.spyOn(history, 'resolve').mockImplementation(async (keys, _, stale) => {
      const mode = [first, second][attempt++];
      expect(keys).toEqual(expect.arrayContaining([reply.key, newcomer.key]));
      stale?.(newcomer.key, newcomer);
      if (mode === 'interrupted') stale?.(reply.key, reply);
      if (mode === 'different rank') stale?.(reply.key, replacement);
      if (mode === 'wrong stamp') stale?.(reply.key, replacement);
      if (mode === 'wrong timestamp')
        stale?.(reply.key, { ...reply, timestamp: reply.timestamp + 1 });
      return new Map();
    });
    vi.mocked(useRecallRuntime).mockReturnValue({ runtime: { history }, revision: 1 });
    await act(async () => rerender());
    expect(attempt).toBe(2);
    expect(result.current.recall?.items.map(({ id }) => id)).toEqual(keep ? [reply.key] : []);
  }
);
