// @vitest-environment jsdom
import { recallRawEvidence } from '../event-store/cache/recallEvidence';
import 'fake-indexeddb/auto';
import { createClient, MatrixEvent, Room, SyncState } from 'matrix-js-sdk';
import { createElement, useMemo } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, create } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import { parseRecallQuery, rankRecallVectors } from './recallIndex';
import { useCommandPaletteRecall } from '../command-palette/useCommandPaletteRecall';
import {
  reportCacheWriteError,
  resetCacheHealthForTesting,
} from '../event-store/cache/cacheHealth';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  readRecallVectorBlock,
  writeRecallVectors,
  type CachedRecallVector,
} from '../event-store/cache/recallRepository';
import { captureCacheStoreWriteLease } from '../event-store/cache/db/cacheStoreDb';
import { saveRoomEventsToCacheCommitted } from '../event-store/cache/db/cacheStoreSaves';
import { clearRoomCachedContent } from '../event-store/cache/db/cacheEviction';
import { purgeRecallVectors } from '../event-store/cache/db/cacheStoreRecall';
import type { RecallEntry, RecallHistory } from './recallHistory';
import { CALL_NOTES_KEY } from '../matrix/protocol/callRow';
import { CALL_TRANSCRIPT_KEY } from '../matrix/protocol/callTranscript';
import { projectRecallMessage } from './recallSources';
import { createRecallMeaning } from './recallMeaning';
import { recallHttpError, RecallProviderError, type RecallProvider } from './recallProvider';

const createRuntime = (allowed: () => boolean, drift = vi.fn()) => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const mx = createClient({ baseUrl: 'https://matrix.example' });
  const history = {
    resolve: vi.fn(async () => new Map<string, RecallEntry>()),
    semanticRooms: () => [],
    semanticCandidates: async () => ({ entries: [], next: undefined }),
    worker: { stop: vi.fn(), send: vi.fn<RecallHistory['worker']['send']>() },
    entries: new Map(),
    current: vi.fn(() => false),
    semanticCurrent: vi.fn(() => false),
    evidence: vi.fn(),
  };
  const meaning = createRecallMeaning(mx, 'fixture', history, allowed, vi.fn(), drift);
  return meaning;
};
const testProvider = (embed: RecallProvider['embed']): RecallProvider => ({
  destination: 'https://embedding.example',
  provider: 'fixture',
  model: 'fixture',
  tags: [],
  signature: 'fixture',
  dimensions: 2,
  maxBatch: 4,
  embed,
});
const storedVector = ({ roomId, key, stamp, sourceIds }: RecallEntry, revision = stamp) => ({
  roomId,
  key: JSON.stringify([key, 0]),
  signature: 'fixture',
  revision,
  sourceIds,
  vector: Int8Array.of(127, 0),
  scale: 1 / 127,
});
const { recallRuntime } = vi.hoisted(() => ({ recallRuntime: vi.fn() }));
vi.mock('./RecallFeature', () => ({ useRecallRuntime: recallRuntime }));
vi.mock('../event-store/cache/recallRepository', () => ({
  readRecallVectorBlock: vi.fn(),
  writeRecallVectors: vi.fn(),
}));
const disk = await vi.importActual<typeof import('../event-store/cache/recallRepository')>(
  '../event-store/cache/recallRepository'
);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('sends only the latest offline question on reconnect, not on indexing revisions', async () => {
  vi.useFakeTimers();
  const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  const mx = createClient({ baseUrl: 'https://matrix.example' });
  const meaning = createRuntime(() => true);
  const embed = vi.fn(async () => [Float32Array.of(1, 0)]);
  const Probe = ({ query }: { query: string }) => {
    useCommandPaletteRecall(
      useMemo(() => parseRecallQuery(query), [query]),
      true,
      false
    );
    return null;
  };
  const view = (query: string, revision: number) => {
    recallRuntime.mockReturnValue({ runtime: { meaning }, revision });
    return createElement(
      MemoryRouter,
      null,
      createElement(MatrixClientProvider, { value: mx }, createElement(Probe, { query }))
    );
  };
  let renderer: ReturnType<typeof create> | undefined;
  try {
    meaning.ready(testProvider(embed));
    act(() => {
      renderer = create(view('', 0));
    });
    act(() => {
      connected.mockReturnValue(false);
      window.dispatchEvent(new Event('offline'));
      renderer?.update(view('earlier question', 1));
    });
    act(() => renderer?.update(view('current question', 1)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(embed).not.toHaveBeenCalled();
    act(() => {
      connected.mockReturnValue(true);
      window.dispatchEvent(new Event('online'));
      renderer?.update(view('current question', 2));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    act(() => renderer?.update(view('current question', 3)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(embed).toHaveBeenCalledExactlyOnceWith(
      'query',
      ['current question'],
      expect.any(AbortSignal),
      expect.any(Function)
    );
  } finally {
    act(() => renderer?.unmount());
    meaning.stop();
  }
});

it('does not dispatch a query after the account revokes consent', async () => {
  let approved = true;
  const meaning = createRuntime(() => approved);
  const embed = vi.fn(async () => [Float32Array.of(1, 0)]);
  try {
    meaning.ready(testProvider(embed));
    const signal = new AbortController().signal;
    await expect(meaning.query('sample question', signal)).resolves.toEqual(Float32Array.of(1, 0));
    approved = false;
    await expect(meaning.query('should not leave the device', signal)).resolves.toBeUndefined();
    expect(embed).toHaveBeenCalledTimes(1);
  } finally {
    meaning.stop();
  }
});

it('invalidates the provider after width drift and does not dispatch again', async () => {
  const review = vi.fn();
  const meaning = createRuntime(() => true, review);
  const embed = vi.fn(async () => {
    throw new RecallProviderError('changed');
  });
  try {
    meaning.ready(testProvider(embed));
    const signal = new AbortController().signal;
    await expect(meaning.query('sample question', signal)).resolves.toBeUndefined();
    expect(review).toHaveBeenCalledOnce();
    expect(meaning.status()).toMatchObject({ state: 'changed', ready: false });
    await expect(meaning.query('another question', signal)).resolves.toBeUndefined();
    expect(embed).toHaveBeenCalledTimes(1);
  } finally {
    meaning.stop();
  }
});

const documentRuntime = (session = 'fixture', durable = false) => {
  if (!durable) vi.useFakeTimers();
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  const mx = createClient({ baseUrl: 'https://matrix.example' });
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  const entry: RecallEntry = {
    roomId: '!room:example.test',
    key: 'message',
    sender: '@writer:example.test',
    sourceIds: ['$one'],
    revision: '$one',
    stamp: 'stamp',
    eventId: '$one',
    timestamp: 1,
    encrypted: false,
    text: 'Document prose',
    kind: 'message',
  };
  const history = {
    resolve: async (keys: string[]): Promise<Map<string, RecallEntry>> =>
      new Map(
        keys.flatMap((key) =>
          history.entries.has(key) ? [[key, history.entries.get(key)!] as const] : []
        )
      ),
    semanticRooms: () => [entry.roomId],
    semanticCandidates: vi
      .fn<RecallHistory['semanticCandidates']>()
      .mockResolvedValue({ entries: [], next: undefined }),
    entries: new Map([[entry.key, entry]]),
    worker: { stop: vi.fn(), send: vi.fn<RecallHistory['worker']['send']>() },
    current: (candidate: RecallEntry): boolean => history.entries.get(candidate.key) === candidate,
    semanticCurrent: (candidate: RecallEntry): boolean =>
      !candidate.encrypted && history.current(candidate),
    evidence: vi.fn(async () => ({
      lease: captureCacheStoreWriteLease(session, entry.roomId),
      proof: new Map([['$one', durable ? recallRawEvidence(raw)! : 'proof']]),
    })),
  };
  const changed = vi.fn();
  const raw = {
    event_id: entry.eventId,
    room_id: entry.roomId,
    sender: entry.sender,
    origin_server_ts: entry.timestamp,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: entry.text },
  };
  const runtime = createRecallMeaning(mx, session, history, () => true, changed, vi.fn());
  const embed = vi.fn(async () => [Float32Array.of(1, 0)]);
  runtime.ready(testProvider(embed));
  return { runtime, entry, changed, embed, history, raw };
};

it('embeds pending titles first and messages newest first', async () => {
  const { runtime, entry, embed, history } = documentRuntime();
  const newest = { ...entry, key: 'newest', timestamp: 3, text: 'Newest document' };
  const title = {
    ...entry,
    key: 'title',
    timestamp: 2,
    text: 'Thread title',
    kind: 'title' as const,
  };
  const queued = [entry, newest, title];
  vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
  vi.mocked(writeRecallVectors).mockResolvedValue(true);
  embed.mockResolvedValue(queued.map(() => Float32Array.of(1, 0)));
  try {
    queued.forEach((candidate) => {
      history.entries.set(candidate.key, candidate);
      runtime.put(candidate);
    });
    await vi.advanceTimersByTimeAsync(700);
    expect(embed.mock.calls[0]).toEqual([
      'document',
      [title.text, newest.text, entry.text],
      expect.anything(),
      expect.any(Function),
    ]);
  } finally {
    runtime.stop();
  }
});

it.each(['visibility change', 'stale read failure'])(
  'leaves admitted meaning results intact when a recent page walk is interrupted by a %s',
  async (interruption) => {
    const { runtime, entry, embed, history } = documentRuntime();
    const candidate = { ...entry, key: 'new-candidate', text: 'New candidate prose' };
    history.entries.set(candidate.key, candidate);
    vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
    vi.mocked(writeRecallVectors).mockResolvedValue(true);
    history.semanticCandidates.mockResolvedValueOnce({ entries: [entry], next: undefined });
    try {
      await vi.advanceTimersByTimeAsync(700);
      expect(runtime.status().count).toBe(1);
      expect(embed).toHaveBeenCalledOnce();
      type Page = Awaited<ReturnType<RecallHistory['semanticCandidates']>>;
      let finish!: (page: Page) => void;
      let reject!: (error: unknown) => void;
      const second = new Promise<Page>((resolve, fail) => {
        finish = resolve;
        reject = fail;
      });
      history.semanticCandidates
        .mockResolvedValueOnce({ entries: [candidate], next: [1, candidate.roomId, 1] })
        .mockReturnValueOnce(second);
      runtime.historyChanged();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(history.semanticCandidates).toHaveBeenCalledTimes(3);
      if (interruption === 'visibility change') {
        vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
        finish({ entries: [], next: undefined });
      } else {
        history.entries.delete(candidate.key);
        runtime.remove(candidate.key);
        reject(new DOMException('Connection closed', 'InvalidStateError'));
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.status()).toMatchObject({ count: 1, ready: true, cacheLimited: false });
      expect(embed).toHaveBeenCalledOnce();
    } finally {
      runtime.stop();
    }
  }
);

it.each(['first', 'second'])(
  'keeps Related usable when the %s candidate page read fails and retries on reconnect',
  async (page) => {
    const { runtime, entry, embed, history } = documentRuntime();
    const partial = { ...entry, key: 'partial', text: 'Partial result' };
    const recovered = { ...entry, key: 'recovered', text: 'Recovered result' };
    // A disk-only projection is evicted if a refresh incorrectly treats failure as exhaustion.
    history.entries.delete(entry.key);
    history.entries.set(partial.key, partial);
    history.entries.set(recovered.key, recovered);
    const current = history.current;
    vi.spyOn(history, 'current').mockImplementation((row) => row === entry || current(row));
    vi.spyOn(history, 'resolve').mockResolvedValue(new Map([[entry.key, entry]]));
    vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
    vi.mocked(writeRecallVectors).mockResolvedValue(true);
    const score = { key: entry.key, start: 0, score: 1 };
    history.worker.send.mockResolvedValue({ id: 0, scores: [score] });
    history.semanticCandidates.mockResolvedValueOnce({ entries: [entry], next: undefined });
    try {
      await vi.advanceTimersByTimeAsync(700);
      expect(runtime.status().count).toBe(1);
      const cursor: Awaited<ReturnType<RecallHistory['semanticCandidates']>>['next'] = [
        1,
        partial.roomId,
        1,
      ];
      if (page === 'second') {
        history.semanticCandidates.mockResolvedValueOnce({ entries: [partial], next: cursor });
      }
      history.semanticCandidates.mockRejectedValueOnce(
        new DOMException('Connection closed', 'InvalidStateError')
      );
      runtime.historyChanged();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(history.semanticCandidates).toHaveBeenLastCalledWith(
        page === 'second' ? cursor : undefined
      );
      expect(runtime.status()).toMatchObject({
        ready: true,
        state: undefined,
        count: 1,
        cacheLimited: true,
      });
      expect(embed).toHaveBeenCalledOnce();
      const signal = new AbortController().signal;
      const vector = await runtime.query('A related question', signal);
      expect(vector).toEqual(Float32Array.of(1, 0));
      vi.mocked(readRecallVectorBlock).mockClear();
      const publish = vi.fn();
      await runtime.rank(vector!, signal, publish);
      expect(publish).toHaveBeenCalledExactlyOnceWith([score], new Map([[entry.key, entry]]));
      expect(readRecallVectorBlock).not.toHaveBeenCalled();

      history.semanticCandidates.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(history.semanticCandidates).not.toHaveBeenCalled();
      history.semanticCandidates.mockResolvedValueOnce({
        entries: [entry, recovered],
        next: undefined,
      });
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(700);
      expect(history.semanticCandidates).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(embed).toHaveBeenCalledTimes(3);
      expect(embed).toHaveBeenLastCalledWith(
        'document',
        [recovered.text],
        expect.any(AbortSignal),
        expect.any(Function)
      );
      expect(runtime.status()).toMatchObject({ ready: true, count: 2, cacheLimited: false });
    } finally {
      runtime.stop();
    }
  }
);

it('does not embed encrypted messages or titles alongside an eligible unencrypted message', async () => {
  const { runtime, entry, embed, history } = documentRuntime();
  const encrypted = [
    { ...entry, key: 'private-message', encrypted: true, text: 'Fictional secret' },
    {
      ...entry,
      key: 'private-title',
      encrypted: true,
      text: 'Fictional private title',
      kind: 'title' as const,
    },
  ];
  vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
  try {
    for (const candidate of [entry, ...encrypted]) {
      history.entries.set(candidate.key, candidate);
      runtime.put(candidate);
    }
    await vi.advanceTimersByTimeAsync(700);
    expect(embed).toHaveBeenCalledExactlyOnceWith(
      'document',
      [entry.text],
      expect.anything(),
      expect.any(Function)
    );
  } finally {
    runtime.stop();
  }
});

it.each([429, 503])(
  'handles a document HTTP %s while a live question is in flight',
  async (status) => {
    const { runtime, entry, embed, history } = documentRuntime();
    const previous = { ...entry, key: 'previous', eventId: '$previous' };
    history.entries.set(previous.key, previous);
    const score = { key: previous.key, start: 0, score: 1 };
    history.worker.send.mockResolvedValue({ id: 0, scores: [score] });
    vi.mocked(readRecallVectorBlock).mockImplementation(async (_session, request) => ({
      rows: typeof request === 'string' ? [storedVector(previous)] : [],
    }));
    type VectorBatch = Awaited<ReturnType<typeof embed>>;
    let rejectDocument!: (error: unknown) => void;
    let finishQuestion!: (vectors: VectorBatch) => void;
    const document = new Promise<VectorBatch>((_resolve, reject) => {
      rejectDocument = reject;
    });
    const question = new Promise<VectorBatch>((resolve) => {
      finishQuestion = resolve;
    });
    embed.mockImplementationOnce(() => document).mockImplementationOnce(() => question);
    const signal = new AbortController().signal;
    try {
      runtime.put(entry);
      await vi.advanceTimersByTimeAsync(700);
      const query = runtime.query('Where did we discuss this?', signal);
      rejectDocument(
        recallHttpError(new Response(null, { status, headers: { 'Retry-After': '5' } }))
      );
      await vi.advanceTimersByTimeAsync(0);
      finishQuestion([Float32Array.of(1, 0)]);
      const vector = await query;
      expect(embed).toHaveBeenCalledTimes(2);
      if (status === 503) {
        expect(vector).toBeUndefined();
        expect(runtime.status()).toMatchObject({ ready: false, state: 'paused' });
        return;
      }
      expect(vector).toEqual(Float32Array.of(1, 0));
      expect(runtime.status()).toMatchObject({ ready: true, state: undefined });
      const publish = vi.fn();
      await runtime.rank(vector!, signal, publish);
      expect(publish).toHaveBeenLastCalledWith([score], new Map([[previous.key, previous]]));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(embed).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(embed).toHaveBeenCalledTimes(3);
      expect(embed).toHaveBeenLastCalledWith(
        'document',
        [entry.text],
        expect.anything(),
        expect.any(Function)
      );
    } finally {
      runtime.stop();
    }
  }
);

it('uses shared backoff when the question itself receives HTTP 429', async () => {
  const { runtime, embed } = documentRuntime();
  embed.mockRejectedValueOnce(recallHttpError(new Response(null, { status: 429 })));
  try {
    await expect(
      runtime.query('A question', new AbortController().signal)
    ).resolves.toBeUndefined();
    expect(runtime.status()).toMatchObject({ ready: false, state: 'paused' });
    expect(embed).toHaveBeenCalledTimes(1);
  } finally {
    runtime.stop();
  }
});

it.each(['read', 'quota'])(
  'stops document dispatch when vector storage fails (%s)',
  async (error) => {
    vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
    if (error === 'read')
      vi.mocked(readRecallVectorBlock).mockRejectedValue(new Error('Unavailable'));
    else
      vi.mocked(writeRecallVectors).mockRejectedValue(
        new DOMException('Full', 'QuotaExceededError')
      );
    const { runtime, entry, embed, changed } = documentRuntime();
    try {
      runtime.put(entry);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(runtime.status().cacheLimited).toBe(true);
      expect(embed).toHaveBeenCalledTimes(error === 'read' ? 0 : 1);
      changed.mockClear();
      await runtime.rank(Float32Array.of(1, 0), new AbortController().signal, vi.fn());
      await runtime.rank(Float32Array.of(1, 0), new AbortController().signal, vi.fn());
      expect(changed).not.toHaveBeenCalled();
      expect(readRecallVectorBlock).toHaveBeenCalledOnce();
    } finally {
      runtime.stop();
    }
  }
);

it('does not embed unsavable documents in a read-only cache, but still accepts a question', async () => {
  vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
  const { runtime, entry, embed } = documentRuntime();
  try {
    runtime.put(entry);
    reportCacheWriteError('test', new DOMException('Full', 'QuotaExceededError'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readRecallVectorBlock).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(await runtime.query('a question', new AbortController().signal)).toBeDefined();
    expect(embed).toHaveBeenCalledOnce();
  } finally {
    runtime.stop();
    resetCacheHealthForTesting();
  }
});

it.each(['native', 'external'])(
  'sends only projected %s call notes to the shared document input',
  async (source) => {
    vi.mocked(readRecallVectorBlock).mockResolvedValue({ rows: [] });
    const { runtime, entry, embed, history } = documentRuntime();
    const mx = createClient({ baseUrl: 'https://matrix.example', userId: entry.sender });
    const room = new Room(entry.roomId, mx, entry.sender);
    const turn = 'Hidden spoken words';
    const call = {
      duration_seconds: 120,
      turns: [{ sender: entry.sender, text: turn, offset_seconds: 12 }],
    };
    const put = (content: object) => {
      const event = new MatrixEvent({
        event_id: entry.eventId,
        room_id: room.roomId,
        sender: entry.sender,
        type: 'm.room.message',
        content: { msgtype: 'm.text', format: 'org.matrix.custom.html', ...content },
      });
      const projected = projectRecallMessage(room, event, [], new Set());
      if (projected) {
        const current = Object.assign(entry, projected);
        history.entries.set(current.key, current);
        runtime.put(current);
      }
    };
    try {
      put({
        body: `📞 Voice call · 2 min\n\nTranscript\n\n[0:12] Speaker: ${turn}`,
        formatted_body: `<p>📞 Voice call · 2 min</p><details><summary>Transcript</summary><p>[0:12] <strong>Speaker</strong>: ${turn}</p></details>`,
        [CALL_TRANSCRIPT_KEY]: call,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(embed).not.toHaveBeenCalled();
      put({
        msgtype: 'm.notice',
        body:
          source === 'native'
            ? 'Visible notes'
            : `Visible notes\n\nTranscript (Others are unidentified, not the recorder):\n\nOthers: ${turn}`,
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$call',
          is_falling_back: true,
          'm.in_reply_to': { event_id: '$call' },
        },
        formatted_body:
          '<textarea>hidden marker</textarea><option>hidden marker</option><noscript>hidden marker</noscript><iframe>hidden marker</iframe><p>Visible notes</p><span aria-hidden="true">hidden marker</span>',
        [CALL_NOTES_KEY]: { call_id: 'call-1' },
        [CALL_TRANSCRIPT_KEY]: source === 'native' ? call : { ...call, source },
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(embed).toHaveBeenCalledExactlyOnceWith(
        'document',
        ['Visible notes'],
        expect.any(AbortSignal),
        expect.any(Function)
      );
    } finally {
      runtime.stop();
    }
  }
);

it.each(['purge', 'clear'] as const)(
  'drops cold vector coverage and reindexes identical content after a real %s',
  async (operation) => {
    const session = `vectors-${operation}`;
    const { runtime, entry, embed, history, raw } = documentRuntime(session, true);
    const put = (candidate: RecallEntry) => {
      history.entries.set(candidate.key, candidate);
      runtime.put(candidate);
    };
    const remove = () => {
      history.entries.delete(entry.key);
      runtime.remove(entry.key);
    };
    vi.mocked(readRecallVectorBlock).mockImplementation(disk.readRecallVectorBlock);
    vi.mocked(writeRecallVectors).mockImplementation(disk.writeRecallVectors);
    const rows = async () => (await disk.readRecallVectorBlock(session, entry.roomId)).rows;
    try {
      await saveRoomEventsToCacheCommitted(session, entry.roomId, [raw]);
      const stored = storedVector(entry);
      const { lease, proof } = await history.evidence();
      await disk.writeRecallVectors(session, entry.roomId, lease, proof, [stored], () => true);
      put(entry);
      await vi.waitFor(() => expect(runtime.status().count).toBe(1), { timeout: 2_000 });
      expect(embed).not.toHaveBeenCalled();
      remove();
      expect(runtime.status().count).toBe(0);
      put({ ...entry });
      await vi.waitFor(() => expect(runtime.status().count).toBe(1), { timeout: 2_000 });
      expect(embed).not.toHaveBeenCalled();

      remove();
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      if (operation === 'clear') {
        await clearRoomCachedContent(session, entry.roomId);
        await saveRoomEventsToCacheCommitted(session, entry.roomId, [raw]);
      } else {
        const purged = purgeRecallVectors(session);
        expect(await rows()).toEqual([]);
        await purged;
      }
      expect(await rows()).toEqual([]);
      put({ ...entry });
      expect(runtime.status().count).toBe(0);
      expect(embed).not.toHaveBeenCalled();
      online.mockReturnValue(true);
      await runtime.rank(Float32Array.of(1, 0), new AbortController().signal, vi.fn());
      expect(history.worker.send).not.toHaveBeenCalled();
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(runtime.status().count).toBe(1), { timeout: 2_000 });
      expect(embed).toHaveBeenCalledOnce();
      expect((await rows()).map((row) => ({ ...row, vector: [...row.vector] }))).toEqual([
        { ...stored, vector: [127, 0] },
      ]);
      expect(runtime.status()).toMatchObject({ count: 1, cacheLimited: false });
    } finally {
      runtime.stop();
    }
  }
);

it('does not score a cold page read for a dropped projection even if identical content returns', async () => {
  const { runtime, entry, history } = documentRuntime();
  type Page = Awaited<ReturnType<typeof readRecallVectorBlock>>;
  let resolve!: (page: Page) => void;
  const promise = new Promise<Page>((done) => {
    resolve = done;
  });
  vi.mocked(readRecallVectorBlock).mockReturnValueOnce(promise);
  try {
    const ranking = runtime.rank(Float32Array.of(1, 0), new AbortController().signal, vi.fn());
    history.entries.delete(entry.key);
    runtime.remove(entry.key);
    const replacement = { ...entry };
    history.entries.set(entry.key, replacement);
    runtime.put(replacement);
    resolve({ rows: [storedVector(entry)] });
    await ranking;
    expect(history.worker.send).not.toHaveBeenCalled();
  } finally {
    runtime.stop();
  }
});

it('does not score a disk vector with an older revision of the current passage', async () => {
  const { runtime, entry, history } = documentRuntime();
  vi.mocked(readRecallVectorBlock).mockResolvedValueOnce({
    rows: [storedVector(entry, 'superseded')],
  });
  try {
    await runtime.rank(Float32Array.of(1, 0), new AbortController().signal, vi.fn());
    expect(readRecallVectorBlock).toHaveBeenCalledExactlyOnceWith(
      'fixture',
      entry.roomId,
      undefined
    );
    expect(history.worker.send).not.toHaveBeenCalled();
  } finally {
    runtime.stop();
  }
});

it('reclaims a page of unchanged disk passages in one read before the next dispatch tick', async () => {
  const { runtime, entry, embed, history } = documentRuntime();
  const batch = Array.from({ length: 12 }, (_, i) => ({ ...entry, key: `entry-${i}` }));
  vi.mocked(readRecallVectorBlock).mockResolvedValue({
    rows: batch.map((item) => storedVector(item)),
  });
  try {
    batch.forEach((item) => {
      history.entries.set(item.key, item);
      runtime.put(item);
    });
    await vi.advanceTimersByTimeAsync(700);
    expect(runtime.status().count).toBe(batch.length);
    expect(readRecallVectorBlock).toHaveBeenCalledExactlyOnceWith(
      'fixture',
      batch.map(({ roomId, key }) => [roomId, JSON.stringify([key, 0])])
    );
    expect(embed).not.toHaveBeenCalled();
  } finally {
    runtime.stop();
  }
});

const pagedDocuments = (size: number, embedded: number) => {
  const { runtime, entry, history } = documentRuntime();
  let entries = Array.from({ length: size }, (_, i) => ({
    ...entry,
    key: `disk-${i}`,
    text: `Disk message ${i}`,
    timestamp: size - i,
  }));
  const rows = new Map<string, CachedRecallVector>(
    entries.slice(0, embedded).map((entry) => {
      const row = storedVector(entry);
      return [row.key, row];
    })
  );
  // Simulate a room epoch: disk hydration returns fresh objects for identical stamps.
  let current = new Set(entries);
  vi.spyOn(history, 'current').mockImplementation((entry) => current.has(entry));
  vi.spyOn(history, 'resolve').mockImplementation(async (keys) => {
    const wanted = new Set(keys);
    return new Map(entries.filter(({ key }) => wanted.has(key)).map((entry) => [entry.key, entry]));
  });
  history.semanticCandidates.mockImplementation(async (before) => {
    const offset = before?.[0] ?? 0;
    const page = entries.slice(offset, offset + 24);
    return { entries: page, next: page.length === 24 ? [offset + 24, entry.roomId, 0] : undefined };
  });
  vi.mocked(readRecallVectorBlock).mockImplementation(async (_session, request) => ({
    rows:
      typeof request === 'string'
        ? [...rows.values()]
        : request.flatMap(([, key]) => {
            const row = rows.get(key);
            return row ? [row] : [];
          }),
  }));
  vi.mocked(writeRecallVectors).mockImplementation(
    async (_session, _room, _lease, _proof, batch) => {
      batch.forEach((row) => rows.set(row.key, row));
      return true;
    }
  );
  const embed = vi.fn<RecallProvider['embed']>(async (_kind, texts) =>
    texts.map(() => Float32Array.of(1, 0))
  );
  runtime.ready({ ...testProvider(embed), maxBatch: 16 });
  return {
    runtime,
    embed,
    renewEpoch: () => {
      entries = entries.map((entry) => ({ ...entry }));
      current = new Set(entries);
      runtime.historyChanged();
    },
    revise: (i: number) => {
      const entry = entries[i]!;
      runtime.remove(entry.key);
      rows.delete(storedVector(entry).key);
      current.delete(entry);
      entries[i] = { ...entry, stamp: 'revised', text: 'New text after edit' };
      current.add(entries[i]);
      runtime.historyChanged();
    },
  };
};

it.each([0, 144])(
  're-admits the unfinished document after unrelated epoch churn (%i newer reusable passages)',
  async (embedded) => {
    const { runtime, embed, renewEpoch } = pagedDocuments(embedded + 17, embedded);
    try {
      await vi.advanceTimersByTimeAsync(embedded ? 10_700 : 700);
      expect(embed).toHaveBeenCalledOnce();
      expect(embed.mock.calls[0]?.[1]).toHaveLength(16);
      renewEpoch();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(embed).toHaveBeenCalledTimes(2);
      expect(embed.mock.calls[1]?.[1]).toEqual([`Disk message ${embedded + 16}`]);
      expect(runtime.status().count).toBe(embedded + 17);
    } finally {
      runtime.stop();
    }
  }
);

it.each([144, 145])(
  'keeps %i verified chunks in coverage when the disk window rotates',
  async (size) => {
    const { runtime, embed, revise } = pagedDocuments(size, size);
    try {
      await vi.advanceTimersByTimeAsync(700);
      expect(runtime.status().count).toBe(144);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(embed).not.toHaveBeenCalled();
      expect(runtime.status().count).toBe(size);
      revise(0);
      expect(runtime.status().count).toBe(size - 1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(embed.mock.calls[0]?.[1]).toEqual(['New text after edit']);
      expect(runtime.status().count).toBe(size);
    } finally {
      runtime.stop();
    }
  }
);

it('publishes unchanged winners when a slow disk scan overlaps unrelated saves', async () => {
  const { runtime, entry, history } = documentRuntime();
  const neighbor = { ...entry, key: 'unrelated' };
  history.entries.set(neighbor.key, neighbor);
  let finish!: (page: Awaited<ReturnType<typeof readRecallVectorBlock>>) => void;
  vi.mocked(readRecallVectorBlock).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  history.worker.send.mockImplementation(async (work) =>
    work.action === 'score'
      ? { id: 0, scores: rankRecallVectors(work.query, work.block, work.previous) }
      : undefined
  );
  try {
    const publish = vi.fn();
    const ranking = runtime.rank(Float32Array.of(1, 0), new AbortController().signal, publish);
    history.entries.delete(neighbor.key);
    runtime.remove(neighbor.key);
    runtime.historyChanged();
    finish({ rows: [storedVector(entry)] });
    await ranking;
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      [{ key: entry.key, start: 0, score: 1 }],
      new Map([[entry.key, entry]])
    );
  } finally {
    runtime.stop();
  }
});
