// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { createClient, Room } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useRecallRuntime } from '../search/RecallFeature';
import type { RecallEntry, RecallHistory } from '../search/recallHistory';
import { getHomeRoomPath } from '../routes/pathUtils';
import { RecallIndex } from '../search/recallIndex';
import { documentKey } from '../search/recallSources';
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
  return { ...doc, key: documentKey(doc), stamp: eventId };
};

const reply = makeEntry('message', '$reply', 'The walrus was spotted near the pier.');
const root = makeEntry('message', ROOT, 'Notes from the harbor.');
const title = makeEntry('title', ROOT, 'Harbor sightings');

const renderRecall = (
  candidates: RecallEntry[],
  stale = new Set<RecallEntry>(),
  { query = 'walrus', hit = reply } = {}
) => {
  const mx = createClient({ baseUrl: 'https://example.test', userId: READER });
  const room = new Room(ROOM, mx, READER);
  room.name = 'Field notes';
  mx.store.storeRoom(room);
  const index = new RecallIndex();
  index.put(hit.key, [{ start: 0, text: hit.text }]);
  const history: RecallHistory = {
    entries: new Map([hit, ...candidates].map((entry) => [entry.key, entry])),
    current: (entry) => !stale.has(entry),
    coverage: () => ({
      rooms: 1,
      titles: 0,
      passages: 1,
      warming: false,
      partial: false,
      limited: false,
      missingKeys: false,
    }),
    worker: {
      send: (work) =>
        Promise.resolve({
          id: 1,
          ranks: work.action === 'search' ? index.search(work.query, work.titlesOnly) : [],
        }),
      stop: vi.fn(),
    },
    evidence: vi.fn(),
    stop: vi.fn(),
  };
  vi.mocked(useRecallRuntime).mockReturnValue({ runtime: { history }, revision: 0 });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter>
      <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
    </MemoryRouter>
  );
  const { result, rerender } = renderHook(
    (text) => ({
      recall: useCommandPaletteRecall(text, true, false),
      location: useLocation(),
    }),
    { wrapper, initialProps: query }
  );
  const expectLabel = (threadName: string) =>
    expect(result.current.recall?.items).toMatchObject([
      { kind: 'message', snippet: hit.text, threadName },
    ]);
  const openReply = async () => {
    const item = result.current.recall?.items[0];
    expect(item?.openRecall).toBeDefined();
    await act(async () => expect(await item?.openRecall?.()).toBe(true));
    expect(result.current.location.pathname).toBe(getHomeRoomPath(ROOM, hit.eventId));
    expect(new URLSearchParams(result.current.location.search).get('threadId')).toBe(ROOT);
  };
  return { expectLabel, rerender: (text = query) => rerender(text), openReply, result };
};

const filler = 'plonvek '.repeat(48);

const expectExcerpt = async (result: ReturnType<typeof renderRecall>['result'], word: string) => {
  await waitFor(() => expect(result.current.recall?.items).toHaveLength(1));
  const { container } = render(
    <CommandPaletteList
      id="results"
      label="Results"
      sections={[{ id: 'history', title: 'History', items: result.current.recall!.items }]}
      onSelect={vi.fn()}
      onHighlight={vi.fn()}
    />
  );
  const marks = [...container.querySelectorAll('mark')];
  expect(marks.map((mark) => mark.textContent)).toEqual([word]);
  const mark = marks[0]!;
  const snippet = mark.parentElement!;
  const lead = document.createRange();
  lead.selectNodeContents(snippet);
  lead.setEndBefore(mark);
  expect(lead.toString().length).toBeLessThanOrEqual(25);
  const text = snippet.textContent ?? '';
  // Under /u, a surrogate in a pair is not matched as a standalone code point.
  expect(/[\uD800-\uDFFF]/u.test(text)).toBe(false);
  return text;
};

it('centers the excerpt on the accented match and highlights it as written', async () => {
  const hit = makeEntry('message', '$reply', `${filler}Zévrulik`);
  const { result, rerender } = renderRecall([], undefined, { query: 'zevrulik', hit });
  expect(await expectExcerpt(result, 'Zévrulik')).toMatch(/^…/);
  rerender('zévrulik');
  expect(await expectExcerpt(result, 'Zévrulik')).toMatch(/^…/);
});

it.each([
  { query: '数据库', word: '数据库', body: `${'请稍等片刻。'.repeat(48)}请检查数据库备份是否成功` },
  { query: '手順', word: '手順', body: `${'詳細は後で知らせます。'.repeat(30)}再起動手順を確認してください` },
  { query: 'release_notes', word: 'ｒｅｌｅａｓｅ＿ｎｏｔｅｓ', body: `${filler}ｒｅｌｅａｓｅ＿ｎｏｔｅｓ` },
  { query: 'cafe', word: 'café', body: `café-bar ${filler}café` },
  { query: 'zevrulik', word: 'Ze\u0301vrulik', body: `${filler}Ze\u0301vrulik` },
  { query: 'zavren', word: 'zavren', body: `${filler}😀abcdefghijklmnopqr zavren` },
])('shows the actual $word match near the front of the excerpt', async ({ query, word, body }) => {
  const hit = makeEntry('message', '$reply', body);
  const { result } = renderRecall([], undefined, { query, hit });
  const snippet = await expectExcerpt(result, word);
  expect(snippet).toMatch(/^…/);
  expect(snippet).not.toContain('café-bar');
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

it('routes the reply when its root was not downloaded', async () => {
  const { expectLabel, openReply } = renderRecall([]);
  await waitFor(() => expectLabel(''));
  await openReply();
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
