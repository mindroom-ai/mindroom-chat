// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createClient, Room } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useRecallRuntime } from '../search/RecallFeature';
import type { RecallEntry, RecallHistory } from '../search/recallHistory';
import { getHomeRoomPath } from '../routes/pathUtils';
import { RecallIndex } from '../search/recallIndex';
import { documentKey } from '../search/recallSources';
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

it('centers the excerpt on the accented match and highlights it as written', async () => {
  const hit = makeEntry('message', '$reply', `${'plonvek '.repeat(48)}Zévrulik`);
  const { result, rerender } = renderRecall([], undefined, { query: 'zevrulik', hit });
  const expectMatch = () =>
    expect(result.current.recall?.items).toMatchObject([
      { kind: 'message', snippet: expect.stringContaining('Zévrulik'), highlights: ['Zévrulik'] },
    ]);
  await waitFor(expectMatch);
  rerender('zévrulik');
  await waitFor(expectMatch);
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
