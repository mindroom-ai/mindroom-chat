import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import {
  createClient,
  Direction,
  EventStatus,
  MatrixEvent,
  Room,
  type IEvent,
  type MatrixClient,
  type Thread,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  clearAttachmentRepositoryMemory,
  downloadCachedAttachment,
  hydrateCachedLongText,
} from '../../event-store/cache/attachmentRepository';
import {
  createLegacyMediaClient,
  persistAttachmentEvents,
} from '../../event-store/cache/__tests__/attachmentFixtures';
import * as cacheDb from '../../event-store/cache/db';
import { resetCacheStoreForTesting } from '../../event-store/cache/db';
import {
  clearLongTextHydrationCache,
  getCachedLongTextContent,
  hydrateLongTextSource,
  type LongTextSource,
} from '../../matrix/protocol/longText';
import {
  clearCanvasPageCache,
  getCachedCanvasDocument,
  hydrateCachedCanvasDocument,
  MAX_CACHED_CANVAS_PAGES,
} from '../../messages/canvas/useCanvasPage';
import {
  createThreadFirstPaintGate,
  getTailLongTextSources,
  FIRST_PAINT_TICK_MS,
  THREAD_FIRST_PAINT_CAP_MS,
  threadSeedHasGap,
  warmThreadContentCache,
} from './threadOpenFirstPaint';
import { deferred } from './test-utils/deferred';

vi.mock('../../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/attachmentRepository')>()),
  downloadCachedAttachment: vi.fn(),
  hydrateCachedLongText: vi.fn(async () => ({})),
}));

const reply = (index: number, longText = false) =>
  new MatrixEvent({
    event_id: `$reply-${index}`,
    room_id: '!room:example.org',
    sender: '@mindroom_dev:example.org',
    origin_server_ts: index,
    type: 'm.room.message',
    content: {
      body: `Reply ${index}`,
      msgtype: 'm.text',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      ...(longText
        ? {
            url: `mxc://example.org/long-${index}`,
            info: { mimetype: 'application/json' },
            'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
          }
        : {}),
    },
  });

const source = (name: string): LongTextSource => ({
  previewContent: { body: name },
  mxcUri: `mxc://example.org/${name}`,
  isV2ContentJson: true,
});

const flush = async () => {
  for (let index = 0; index < 5; index += 1) await Promise.resolve();
};

beforeEach(() => {
  vi.mocked(hydrateCachedLongText).mockReset().mockResolvedValue({});
  clearLongTextHydrationCache();
  clearCanvasPageCache();
  vi.mocked(downloadCachedAttachment).mockReset();
});
afterEach(() => vi.useRealTimers());

describe('threadSeedHasGap', () => {
  it('detects missing replies when the bundled root count lags the thread length', () => {
    const mx = createClient({ baseUrl: 'https://example.org' });
    const room = new Room('!room:example.org', mx, '@user:example.org');
    const rootEvent = new MatrixEvent({
      event_id: '$root',
      unsigned: { 'm.relations': { 'm.thread': { count: 1 } } },
    });
    vi.spyOn(room, 'getThread').mockReturnValue({
      rootEvent,
      events: [],
      length: 2,
      initialEventsFetched: false,
      getUnfilteredTimelineSet: () => room.getUnfilteredTimelineSet(),
    } as unknown as Thread);

    expect(threadSeedHasGap(room, '$root', [reply(1)])).toBe(true);
    expect(threadSeedHasGap(room, '$root', [reply(1), reply(2)])).toBe(false);
  });

  it('still detects a gap when a failed local echo sits alongside a partial seed', () => {
    const mx = createClient({ baseUrl: 'https://example.org' });
    const room = new Room('!room:example.org', mx, '@user:example.org');
    const rootEvent = new MatrixEvent({
      event_id: '$root',
      unsigned: { 'm.relations': { 'm.thread': { count: 2 } } },
    });
    const r2 = reply(2);
    r2.setThreadId('$root');
    const failedEcho = reply(99);
    failedEcho.setThreadId('$root');
    failedEcho.setStatus(EventStatus.NOT_SENT);
    vi.spyOn(room, 'getThread').mockReturnValue({
      id: '$root',
      rootEvent,
      events: [r2, failedEcho],
      length: 3,
      pendingReplyCount: 1,
      initialEventsFetched: false,
      getUnfilteredTimelineSet: () => room.getUnfilteredTimelineSet(),
    } as unknown as Thread);

    expect(threadSeedHasGap(room, '$root', [r2])).toBe(true);
  });
});

describe('threadSeedHasGap after a sync gap', () => {
  const openThread = (backwardToken: string | null, fields: Partial<Thread> = {}) => {
    const mx = createClient({ baseUrl: 'https://example.org' });
    const room = new Room('!room:example.org', mx, '@user:example.org');
    const rootEvent = new MatrixEvent({
      event_id: '$root',
      // From before the gap: the thread has more replies by now.
      unsigned: { 'm.relations': { 'm.thread': { count: 1 } } },
    });
    const timelineSet = new Room(
      '!thread:example.org',
      mx,
      '@user:example.org'
    ).getUnfilteredTimelineSet();
    timelineSet.getLiveTimeline().setPaginationToken(backwardToken, Direction.Backward);
    timelineSet.addLiveEvent(reply(9), { addToState: false });
    vi.spyOn(room, 'getThread').mockReturnValue({
      id: '$root',
      rootEvent,
      events: [],
      length: 1,
      initialEventsFetched: true,
      getUnfilteredTimelineSet: () => timelineSet,
      ...fields,
    } as unknown as Thread);
    return room;
  };
  const cached = { eventCount: 2, relationSnapshotComplete: false, tailLoaded: true };

  it('waits for the cache to tell whether older rows join the replies a loaded thread holds', () => {
    const room = openThread('before-newest');
    expect(threadSeedHasGap(room, '$root', [reply(1)])).toBe(true);
    expect(threadSeedHasGap(room, '$root', [reply(1)], { ...cached, hasSyncGap: true })).toBe(true);
    expect(threadSeedHasGap(room, '$root', [reply(1)], { ...cached, hasSyncGap: false })).toBe(
      false
    );
    // The cache holds no page: nothing is left to wait for.
    expect(threadSeedHasGap(room, '$root', [reply(1)], null)).toBe(false);
  });

  it('does not wait for a loaded thread that reaches its start', () => {
    expect(threadSeedHasGap(openThread(null), '$root', [])).toBe(false);
  });

  it("waits for the cache when a prewarmed seed is not what the server's summary names", () => {
    // The seed and the live reply 9 are as many as either summary counts.
    const seed = [reply(1)];
    const openUnloaded = (latest: number) =>
      openThread('before-newest', {
        events: [reply(9)],
        initialEventsFetched: false,
        serverThreadSummary: { count: 1, latest_event: reply(latest).event as IEvent },
      });
    expect(threadSeedHasGap(openUnloaded(1), '$root', seed)).toBe(true);
    expect(threadSeedHasGap(openUnloaded(1), '$root', seed, { ...cached, hasSyncGap: true })).toBe(
      true
    );
    expect(threadSeedHasGap(openUnloaded(1), '$root', seed, cached)).toBe(false);
    expect(threadSeedHasGap(openUnloaded(9), '$root', seed)).toBe(false);
  });

  it('waits for the cache when cached rows stand beside live ones without a server summary', () => {
    const openRestored = (events: MatrixEvent[]) =>
      openThread('before-newest', { events, initialEventsFetched: false });
    const room = openRestored([reply(9)]);
    expect(threadSeedHasGap(room, '$root', [reply(1)])).toBe(true);
    expect(threadSeedHasGap(room, '$root', [reply(1)], null)).toBe(false);
    // Either kind alone has no hole inside, so the known count decides.
    expect(threadSeedHasGap(room, '$root', [reply(9)])).toBe(false);
    expect(threadSeedHasGap(openRestored([]), '$root', [reply(1)])).toBe(false);
  });
});

describe('getTailLongTextSources', () => {
  it('reads the long texts of the last ten visible rows in order', () => {
    const rows = Array.from({ length: 14 }, (_, index) => reply(index, [3, 4, 12].includes(index)));
    rows.push(new MatrixEvent({ ...reply(14).event, type: 'm.room.redaction' }));
    expect(getTailLongTextSources(rows, undefined).map((tail) => tail.mxcUri)).toEqual([
      'mxc://example.org/long-4',
      'mxc://example.org/long-12',
    ]);
  });
});

describe('createThreadFirstPaintGate', () => {
  it('stays held while a long text that replaced the tail mid-load is still cold', async () => {
    const first = deferred<Record<string, unknown>>();
    const second = deferred<Record<string, unknown>>();
    vi.mocked(hydrateCachedLongText)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    let tail = [source('a')];
    const onRelease = vi.fn();
    const gate = createThreadFirstPaintGate({
      held: true,
      mx: {} as MatrixClient,
      readTail: () => tail,
      onRelease,
    });
    gate.ready();
    // The row is edited, or a live long reply arrives, while A loads.
    tail = [source('b')];
    gate.ready();
    first.resolve({});
    await flush();
    expect(onRelease).not.toHaveBeenCalled();
    expect(vi.mocked(hydrateCachedLongText).mock.calls.map(([, next]) => next.mxcUri)).toEqual([
      'mxc://example.org/a',
      'mxc://example.org/b',
    ]);
    second.resolve({});
    await vi.waitFor(() => expect(onRelease).toHaveBeenCalledTimes(1));
    gate.cancel();
  });

  it('releases without retrying a long text that is still cold after hydration', async () => {
    const onRelease = vi.fn();
    createThreadFirstPaintGate({
      held: true,
      mx: {} as MatrixClient,
      readTail: () => [source('broken'), source('broken')],
      onRelease,
    }).ready();
    await vi.waitFor(() => expect(onRelease).toHaveBeenCalledTimes(1));
    expect(hydrateCachedLongText).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('cancels a streaming tail on close (shared: %s)', async (shared) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('indexedDB', new IDBFactory());
    onTestFinished(() => {
      clearAttachmentRepositoryMemory();
      resetCacheStoreForTesting();
      vi.unstubAllGlobals();
    });
    const repository = await vi.importActual<
      typeof import('../../event-store/cache/attachmentRepository')
    >('../../event-store/cache/attachmentRepository');
    const hydrate = vi
      .mocked(hydrateCachedLongText)
      .mockImplementationOnce(repository.hydrateCachedLongText);
    const mx = createLegacyMediaClient({
      baseUrl: 'https://example.org',
      userId: '@test:example.org',
    });
    const rows = [reply(1, true)];
    await persistAttachmentEvents(mx, rows);
    const tail = getTailLongTextSources(rows, undefined)[0]!;
    const streaming = deferred<AbortSignal>();
    const finish = deferred<void>();
    const chunks = ['{"body":', '"Full reply"}'];
    const encode = new TextEncoder();
    const fetchMock = vi.fn(async (_url: string, { signal }: { signal: AbortSignal }) => {
      const stream = new ReadableStream<Uint8Array>({
        start(stream) {
          signal.addEventListener('abort', () => stream.error(signal.reason), { once: true });
          stream.enqueue(encode.encode(chunks[0]));
        },
        async pull(stream) {
          streaming.resolve(signal);
          await finish.promise;
          if (signal.aborted) return;
          stream.enqueue(encode.encode(chunks[1]));
          stream.close();
        },
      });
      return new Response(stream);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onRelease = vi.fn();
    const gate = createThreadFirstPaintGate({ held: true, mx, readTail: () => [tail], onRelease });
    gate.ready();
    const transportSignal = await streaming.promise;
    // An independent reader can use the bytes without claiming the event's offline body.
    const reader = shared
      ? repository.downloadCachedAttachment(mx, { mxcUri: tail.mxcUri })
      : undefined;
    gate.cancel();
    finish.resolve();
    if (reader) await expect(reader.then((blob) => blob.text())).resolves.toBe(chunks.join(''));
    await hydrate.mock.results[0]!.value;
    vi.advanceTimersByTime(THREAD_FIRST_PAINT_CAP_MS);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onRelease).not.toHaveBeenCalled();
    expect({
      aborted: transportSignal.aborted,
      parsed: getCachedLongTextContent(tail, mx),
      saved: await repository.getCachedAttachmentCacheMetadata(mx, tail.mxcUri),
    }).toEqual({ aborted: !shared, parsed: undefined, saved: undefined });
  });

  it('does not start saving a long text after closing during blob validation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('indexedDB', new IDBFactory());
    const validationStarted = deferred<void>();
    const resumeValidation = deferred<void>();
    const readText = Blob.prototype.text;
    const text = vi.spyOn(Blob.prototype, 'text').mockImplementationOnce(function (this: Blob) {
      validationStarted.resolve();
      return resumeValidation.promise.then(() => readText.call(this));
    });
    const put = vi.spyOn(cacheDb, 'putCachedAttachment');
    onTestFinished(() => {
      text.mockRestore();
      put.mockRestore();
      clearAttachmentRepositoryMemory();
      resetCacheStoreForTesting();
      vi.unstubAllGlobals();
    });
    const repository = await vi.importActual<
      typeof import('../../event-store/cache/attachmentRepository')
    >('../../event-store/cache/attachmentRepository');
    const hydrate = vi
      .mocked(hydrateCachedLongText)
      .mockImplementationOnce(repository.hydrateCachedLongText);
    const mx = createLegacyMediaClient({
      baseUrl: 'https://example.org',
      userId: '@test:example.org',
    });
    const rows = [reply(1, true)];
    await persistAttachmentEvents(mx, rows);
    const tail = getTailLongTextSources(rows, undefined)[0]!;
    vi.stubGlobal('fetch', async () => new Response('{"body":"Full reply"}'));
    const onRelease = vi.fn();
    const gate = createThreadFirstPaintGate({ held: true, mx, readTail: () => [tail], onRelease });
    gate.ready();
    await validationStarted.promise;
    gate.cancel();
    resumeValidation.resolve();

    await expect(hydrate.mock.results[0]!.value).resolves.toEqual(tail.previewContent);
    expect(put).not.toHaveBeenCalled();
    expect(onRelease).not.toHaveBeenCalled();
  });

  it('releases at the cap from the open while a sidecar hangs, and never once cancelled or not held', () => {
    vi.useFakeTimers();
    vi.mocked(hydrateCachedLongText).mockReturnValue(new Promise(() => undefined));
    const held = vi.fn();
    const options = { mx: {} as MatrixClient, readTail: () => [source('slow')] };
    const gate = createThreadFirstPaintGate({ ...options, held: true, onRelease: held });
    vi.advanceTimersByTime(THREAD_FIRST_PAINT_CAP_MS - 100);
    gate.ready();
    vi.advanceTimersByTime(100);
    expect(held).toHaveBeenCalledTimes(1);
    const signal = vi.mocked(hydrateCachedLongText).mock.calls[0]?.[2];
    expect(signal?.aborted).toBe(false);
    gate.cancel();
    expect(signal?.aborted).toBe(true);

    const cancelled = vi.fn();
    createThreadFirstPaintGate({ ...options, held: true, onRelease: cancelled }).cancel();
    const open = vi.fn();
    const notHeld = createThreadFirstPaintGate({ ...options, held: false, onRelease: open });
    notHeld.ready();
    vi.advanceTimersByTime(THREAD_FIRST_PAINT_CAP_MS);
    expect(cancelled).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(notHeld.held).toBe(false);
    expect(hydrateCachedLongText).toHaveBeenCalledTimes(1);
  });

  it('leaves out the time a busy page takes from a wait for replies, not for long texts', () => {
    vi.useFakeTimers();
    vi.mocked(hydrateCachedLongText).mockReturnValue(new Promise(() => undefined));
    const mx = {} as MatrixClient;
    const open = () => {
      const onRelease = vi.fn();
      const readTail = () => [source('slow')];
      return {
        onRelease,
        gate: createThreadFirstPaintGate({ held: true, mx, readTail, onRelease }),
      };
    };
    const replies = open();
    const texts = open();
    texts.gate.ready();
    // The page was busy: the clock moved on past the cap, and only one tick gets through.
    const busy = performance.now() + THREAD_FIRST_PAINT_CAP_MS;
    const clock = vi.spyOn(performance, 'now').mockReturnValue(busy);
    onTestFinished(() => clock.mockRestore());
    vi.advanceTimersByTime(FIRST_PAINT_TICK_MS);
    expect(texts.onRelease).toHaveBeenCalledTimes(1);
    expect(replies.onRelease).not.toHaveBeenCalled();
    replies.gate.cancel();
  });
});

const canvasDoc = (index: number) => ({ mxcUrl: `mxc://example.org/canvas-${index}`, size: 12 });
const canvasReply = (index: number, msgtype = 'm.notice', authority?: Record<string, unknown>) => {
  const { mxcUrl, size } = canvasDoc(index);
  return new MatrixEvent({
    ...reply(index).event,
    content: {
      ...reply(index).getContent(),
      msgtype,
      'io.mindroom.ui_action': {
        version: 1,
        action: 'show_canvas',
        requester_id: '@alice:example.org',
        agent_user_id: '@mindroom_dev:example.org',
        room_id: '!room:example.org',
        thread_id: '$root',
        ...authority,
        canvas: { title: 'Report', document: { url: mxcUrl, size, mimetype: 'text/html' } },
      },
    },
  });
};

it('warms cold canvas and long-text rows newest first, with four cancellable workers', async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const controller = new AbortController();
  await hydrateLongTextSource(source('long-7'), async () => '{"body":"cached"}', mx);
  vi.mocked(downloadCachedAttachment).mockResolvedValueOnce(new Blob(['<p>Cached</p>']));
  await hydrateCachedCanvasDocument(mx, undefined, canvasDoc(8));

  const started: string[] = [];
  const pending = new Map<string, () => void>();
  const start = (mxcUri: string, signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      expect(signal).toBe(controller.signal);
      started.push(mxcUri.split('/').at(-1)!);
      const finish = () => {
        pending.delete(mxcUri);
        signal?.removeEventListener('abort', finish);
        reject(new Error('Download interrupted'));
      };
      pending.set(mxcUri, finish);
      signal?.addEventListener('abort', finish, { once: true });
    });
  vi.mocked(downloadCachedAttachment).mockImplementation((_, doc, options) =>
    start(doc.mxcUri, options?.signal)
  );
  vi.mocked(hydrateCachedLongText).mockImplementation((_, sidecar, signal) =>
    start(sidecar.mxcUri, signal)
  );

  const edit = new MatrixEvent({
    ...reply(9, true).event,
    content: {
      ...reply(9, true).getContent(),
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply-1' },
    },
  });
  const revisedCanvas = canvasReply(6);
  // The server's bundled edit omits room_id; it still owns the bytes through its parent.
  revisedCanvas.makeReplaced(
    new MatrixEvent({
      event_id: '$canvas-edit',
      origin_server_ts: 10,
      sender: revisedCanvas.getSender(),
      type: 'm.room.message',
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply-6' },
        'm.new_content': revisedCanvas.getOriginalContent(),
      },
    })
  );
  const redaction = new MatrixEvent({ ...canvasReply(10).event, type: 'm.room.redaction' });
  const rows = [
    reply(1, true),
    canvasReply(2),
    reply(3, true),
    canvasReply(4),
    reply(5, true),
    revisedCanvas,
    reply(7, true),
    canvasReply(8),
    edit,
    redaction,
  ];
  const warming = warmThreadContentCache(mx, rows, undefined, controller.signal);
  expect(started).toEqual(['canvas-6', 'long-5', 'canvas-4', 'long-3']);
  expect(vi.mocked(downloadCachedAttachment)).toHaveBeenCalledWith(
    mx,
    expect.objectContaining({ mxcUri: canvasDoc(6).mxcUrl }),
    expect.objectContaining({
      roomId: '!room:example.org',
      eventId: '$reply-6',
      revisionId: '$canvas-edit',
      revisionTs: 10,
    })
  );
  pending.get(canvasDoc(6).mxcUrl)!();
  await vi.waitFor(() => expect(started.at(-1)).toBe('canvas-2'));
  expect(pending.size).toBe(4);
  controller.abort();
  await warming;
  expect(pending.size).toBe(0);
  expect(started).toEqual(['canvas-6', 'long-5', 'canvas-4', 'long-3', 'canvas-2']);
});

it('does not warm a canvas upload hidden in a text message', async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  await warmThreadContentCache(
    mx,
    [canvasReply(1, 'm.text')],
    undefined,
    new AbortController().signal
  );
  expect(downloadCachedAttachment).not.toHaveBeenCalled();
});

it.each([
  ['an accepted', {}, 3, '$reply-3'],
  ['an inline-changing', { inline: true }, 1, ''],
  ['a requester-changing', { requester_id: '@bob:example.org' }, 1, ''],
] as const)(
  'warms the displayed canvas revision for %s relation edit',
  async (_, authority, shown, revisionId) => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    const root = canvasReply(1);
    const canvasEdit = (index: number, overrides?: Record<string, unknown>) => {
      const updated = canvasReply(index, 'm.notice', overrides);
      return new MatrixEvent({
        ...updated.event,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: root.getId() },
          'm.new_content': updated.getContent(),
        },
      });
    };
    root.makeReplaced(canvasEdit(2));
    const room = new Room(root.getRoomId()!, mx, mx.getSafeUserId());
    const timelineSet = room.getUnfilteredTimelineSet();
    timelineSet.relations.aggregateChildEvent(canvasEdit(3, authority), timelineSet);

    const html = '<p>Report</p>';
    vi.mocked(downloadCachedAttachment).mockResolvedValue(new Blob([html]));
    await warmThreadContentCache(mx, [root], timelineSet, new AbortController().signal);
    expect(downloadCachedAttachment).toHaveBeenCalledExactlyOnceWith(
      mx,
      expect.objectContaining({ mxcUri: canvasDoc(shown).mxcUrl }),
      expect.objectContaining({
        roomId: '!room:example.org',
        eventId: '$reply-1',
        revisionId,
        revisionTs: shown,
      })
    );
    expect(getCachedCanvasDocument(mx, canvasDoc(shown))).toBe(html);
  }
);

it('keeps the newest canvas pages when a thread has more uploads than the cache can hold', async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const count = MAX_CACHED_CANVAS_PAGES + 1;
  const rows = Array.from({ length: count }, (_, index) => canvasReply(index));
  const html = '<p>Report</p>';
  const downloads = vi
    .mocked(downloadCachedAttachment)
    .mockImplementation(async () => new Blob([html]));
  await hydrateCachedCanvasDocument(mx, undefined, canvasDoc(count - 1));
  downloads.mockClear();
  // A repeated reference does not take one of the cache's slots.
  rows.push(canvasReply(count - 1));
  await warmThreadContentCache(
    mx,
    [reply(0, true), ...rows],
    undefined,
    new AbortController().signal
  );
  expect(downloads).toHaveBeenCalledTimes(MAX_CACHED_CANVAS_PAGES - 1);
  expect(getCachedCanvasDocument(mx, canvasDoc(0))).toBeUndefined();
  expect(getCachedCanvasDocument(mx, canvasDoc(1))).toBe(html);
  expect(getCachedCanvasDocument(mx, canvasDoc(count - 1))).toBe(html);
  expect(hydrateCachedLongText).toHaveBeenCalledTimes(1);
});

it('limits speculative sidecar hydration to the newest distinct long texts', async () => {
  const mx = {} as MatrixClient;
  const rows = Array.from({ length: 40 }, (_, index) => reply(index, true));
  rows.push(reply(39, true));
  await hydrateLongTextSource(source('long-39'), async () => '{"body":"cached"}', mx);
  await warmThreadContentCache(mx, rows, undefined, new AbortController().signal);
  const loaded = vi.mocked(hydrateCachedLongText).mock.calls.map(([, sidecar]) => sidecar.mxcUri);
  expect(loaded).toHaveLength(31);
  expect(loaded[0]).toBe('mxc://example.org/long-38');
  expect(loaded.at(-1)).toBe('mxc://example.org/long-8');
});
