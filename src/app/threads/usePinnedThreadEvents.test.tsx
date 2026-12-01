// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MatrixEvent, type IEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  loadCachedAttachment,
  loadCachedRoomEvent,
  putCachedAttachment,
  readRoomAttachmentStorage,
  loadLatestCachedThreadEvents,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../event-store/cache/db';
import { readRoomMissingAttachmentEventIds } from '../event-store/cache/db/cacheStoreAttachments';
import * as eventRepository from '../event-store/cache/eventRepository';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  getRoomStandaloneRoots,
  loadRoomStandaloneRoots,
  notifyStandaloneRootRecovery,
} from '../event-store/threads/roomStandaloneRoots';
import {
  deferred,
  edit,
  messages,
  tombstone,
  redaction,
  roomId,
  sessionId,
  setup,
  text,
  waitFor,
} from './overview/useRoomStandaloneRoots.test.shared';
import { updateRoomOfflineProgress } from '../event-store/cache/db/cacheStoreMeta';
import { MAX_STANDALONE_ROOTS } from '../event-store/cache/eventRepository';
import { useRoomStandaloneRoots } from './overview/useRoomStandaloneRoots';
import { withStandaloneThreadRoots } from './overview/useThreadIndex';
import { usePinnedThreadEvents } from './usePinnedThreadEvents';

vi.mock('../matrix/session/useSessionStore', async (original) => ({
  ...(await original<typeof import('../matrix/session/useSessionStore')>()),
  useActiveSession: () => ({ sessionId }),
}));

const root = text('$pin', 100);
const pinEdit = (id: string, ts: number, body: string) => edit(root.event_id, body, { id, ts });
const withEdit = (replacement: Partial<IEvent>): IEvent => ({
  ...root,
  unsigned: { 'm.relations': { 'm.replace': replacement } },
});
const cached = withEdit(pinEdit('$B', 130, 'B'));
const older = withEdit(pinEdit('$A', 110, 'A'));

const mount = (fixture: ReturnType<typeof setup>, initial = cached) => {
  const { mx, room } = fixture;
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...text('$pin-state', 140),
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned: [initial.event_id] },
    }),
  ]);
  const client = new QueryClient();
  const key = [roomId, initial.event_id, undefined];
  client.setQueryData(key, mx.getEventMapper({ decrypt: false })(structuredClone(initial)));
  const { promise, resolve: finish } = deferred<IEvent>();
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(promise);
  const view = renderHook(() => usePinnedThreadEvents(room, true), {
    wrapper: ({ children }) => (
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </MatrixClientProvider>
    ),
  });
  return { ...view, client, key, fetch, finish };
};

it.each(['rollback', 'clear', 'tombstone'] as const)(
  'persists an authoritative pin %s through catalog recovery',
  async (kind) => {
    const f = setup();
    await saveRoomEventsToCache(sessionId, roomId, [structuredClone(cached)], null);
    await saveThreadEventsToCache(sessionId, roomId, root.event_id, [], structuredClone(cached));
    await loadRoomStandaloneRoots(f.options);
    const pin = f.room.getKnownEvent(root.event_id);
    const view = mount(f);
    const expectedId = kind === 'rollback' ? '$A' : undefined;
    const expectedBody = kind === 'rollback' ? 'A' : root.content.body;
    const removal = tombstone(root, { ...redaction(root.event_id), event_id: '$delete' });
    try {
      await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
      expect(view.result.current[0]?.getContent().body).toBe('B');
      await act(async () =>
        view.finish(kind === 'rollback' ? older : kind === 'clear' ? root : removal)
      );
      await waitFor(async () => {
        const saved = await loadCachedRoomEvent(sessionId, roomId, root.event_id);
        const meta = (await loadLatestCachedThreadEvents(sessionId, roomId, root.event_id, 10))
          .rootEvent;
        for (const row of [saved, meta]) {
          expect(row?.event_id).toBe(root.event_id);
          expect(row?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(expectedId);
          expect(row?.unsigned?.redacted_because?.event_id).toBe(
            kind === 'tombstone' ? '$delete' : undefined
          );
        }
      });
      notifyStandaloneRootRecovery(f.room, []);
      await loadRoomStandaloneRoots(f.options);
      if (kind === 'tombstone') expect(pin?.getContent().body).toBeUndefined();
      else expect(pin?.getContent().body).toBe(expectedBody);
    } finally {
      view.unmount();
      view.client.clear();
    }
  }
);

it('accepts the same cache revision discovered by Compact during /event', async () => {
  const f = setup();
  await saveRoomEventsToCache(sessionId, roomId, [structuredClone(cached)], null);
  const view = mount(f);
  try {
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    expect(f.room.findEventById(root.event_id)).toBeUndefined();
    await act(async () => loadRoomStandaloneRoots(f.options));
    const discovered = f.room.findEventById(root.event_id);
    expect(discovered?.getContent().body).toBe('B');
    expect(discovered).not.toBe(view.client.getQueryData(view.key));
    await act(async () => view.finish(older));
    await waitFor(() => expect(view.result.current[0]?.getContent().body).toBe('A'));
  } finally {
    view.unmount();
    view.client.clear();
  }
});

it('decrypts the new bundled edit with the room ID, without inserting either cache row for a remote-only pin', async () => {
  const f = setup();
  f.room.addKnownEvent(f.mx.getEventMapper()(structuredClone(cached)));
  const bundled = {
    ...pinEdit('$encrypted', 170, 'decoded'),
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample', algorithm: 'm.megolm.v1.aes-sha2' },
  };
  const { room_id: _roomId, ...withoutRoomId } = bundled;
  const decrypt = vi.spyOn(f.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    expect(event.getRoomId()).toBe(roomId);
    event['setClearData']({
      clearEvent: {
        type: 'm.room.message',
        content: pinEdit('$encrypted', 170, 'decoded').content,
      },
    });
  });
  const view = mount(f);
  try {
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    await act(async () => view.finish(withEdit(withoutRoomId)));
    await waitFor(() => expect(view.result.current[0]?.getContent().body).toBe('decoded'));
    const held = f.room.getKnownEvent(root.event_id)!;
    expect(decrypt).toHaveBeenCalledWith(getAppliedEdit(held));
    await waitFor(() => expect(view.client.getQueryData(view.key)).toBe(held));
    expect(await loadCachedRoomEvent(sessionId, roomId, root.event_id)).toBeUndefined();
    expect(
      (await loadLatestCachedThreadEvents(sessionId, roomId, root.event_id, 10)).rootEvent
    ).toBeUndefined();
  } finally {
    view.unmount();
    view.client.clear();
  }
});

const image = (name: string) => ({
  msgtype: 'm.image',
  body: `${name}.png`,
  url: `mxc://example.org/${name}`,
  info: { mimetype: 'image/png', size: 4 },
});
const imageEdit = (id: string, ts: number, name: string) => {
  const result = pinEdit(id, ts, name);
  return { ...result, content: { ...result.content, 'm.new_content': image(name) } };
};

it.each(['rollback', 'tombstone'] as const)(
  'retires an unshared pinned attachment on %s',
  async (kind) => {
    const f = setup();
    const retiring = kind === 'rollback' ? image('newer') : image('original');
    const newer = imageEdit('$B', 130, 'newer');
    const original = { ...root, content: image('original') };
    const current = kind === 'rollback' ? withEdit(newer) : original;
    const olderEdit = imageEdit('$A', 110, 'older');
    const revised = kind === 'rollback' ? withEdit(olderEdit) : tombstone(original);
    const put = (mxcUri: string, revision?: IEvent) =>
      putCachedAttachment(
        sessionId,
        { mxcUri, bytes: new ArrayBuffer(4), mimeType: 'image/png' },
        {
          roomId,
          eventId: root.event_id,
          revisionTs: revision?.origin_server_ts ?? root.origin_server_ts,
          ...(revision ? { revisionId: revision.event_id } : {}),
        }
      );
    const event = f.mx.getEventMapper({ decrypt: false })(structuredClone(current));
    await eventRepository.persistRoomEventCacheSnapshot({
      sessionId,
      room: f.room,
      events: [event],
    }).write;
    if (kind === 'rollback') await saveRoomEventsToCache(sessionId, roomId, [newer]);
    expect(await put(retiring.url, kind === 'rollback' ? newer : undefined)).toBe('committed');
    expect(await readRoomAttachmentStorage(sessionId, roomId)).toMatchObject({
      saved: 1,
      bytes: 4,
    });
    const view = mount(f, current);
    try {
      const before = view.client.getQueryData(view.key);
      await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
      await act(async () => view.finish(revised));
      await waitFor(() => expect(view.client.getQueryData(view.key)).not.toBe(before));
      expect(await loadCachedAttachment(sessionId, retiring.url)).toBeUndefined();
      expect(await readRoomAttachmentStorage(sessionId, roomId)).toMatchObject({
        saved: 0,
        bytes: 0,
        missing: kind === 'rollback' ? 1 : 0,
      });
      const missing = await readRoomMissingAttachmentEventIds(sessionId, roomId);
      expect(missing).toEqual(kind === 'rollback' ? [root.event_id] : []);
      if (kind === 'rollback') {
        expect(await loadCachedRoomEvent(sessionId, roomId, newer.event_id)).toBeUndefined();
        expect(await put(image('older').url, olderEdit)).toBe('committed');
        expect(await readRoomAttachmentStorage(sessionId, roomId)).toMatchObject({
          saved: 1,
          bytes: 4,
          missing: 0,
        });
      }
    } finally {
      view.unmount();
      view.client.clear();
    }
  }
);

it('scrubs a pinned reply tombstone from its cached parent preview', async () => {
  const f = setup();
  const parentId = '$parent';
  const reply = {
    ...root,
    content: {
      ...root.content,
      body: 'deleted reply',
      'm.relates_to': { rel_type: 'm.thread', event_id: parentId },
    },
  };
  const parent = {
    ...text(parentId, 90),
    unsigned: { 'm.relations': { 'm.thread': { count: 1, latest_event: reply } } },
  };
  await saveRoomEventsToCache(sessionId, roomId, [parent]);
  await saveThreadEventsToCache(sessionId, roomId, parentId, [reply], parent);
  const view = mount(f, reply);
  try {
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    await act(async () => view.finish(tombstone(reply)));
    await waitFor(() =>
      expect(view.client.getQueryData<MatrixEvent>(view.key)?.isRedacted()).toBe(true)
    );
    const thread = await loadLatestCachedThreadEvents(sessionId, roomId, parentId, 10);
    for (const copy of [thread.rootEvent, await loadCachedRoomEvent(sessionId, roomId, parentId)]) {
      const bundle = copy?.unsigned?.['m.relations']?.['m.thread'];
      expect(bundle?.count).toBe(0);
      expect(bundle?.latest_event).toBeUndefined();
    }
    expect(thread.events[0]?.unsigned?.redacted_because).toBeDefined();
  } finally {
    view.unmount();
    view.client.clear();
  }
});

it('keeps the rollback when a startup scan resumes from a buffered stale row', async () => {
  const f = setup();
  await saveRoomEventsToCache(sessionId, roomId, [structuredClone(cached)], null);
  const read = eventRepository.loadCachedStandaloneRootsForRoom;
  const buffered = deferred<void>();
  const release = deferred<void>();
  vi.spyOn(eventRepository, 'loadCachedStandaloneRootsForRoom').mockImplementationOnce(
    async (options) => {
      const page = await read(options);
      expect(page?.events[0]?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe('$B');
      buffered.resolve();
      await release.promise;
      return page;
    }
  );
  const view = mount(f);
  const scan = loadRoomStandaloneRoots(f.options);
  try {
    await buffered.promise;
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    expect(f.room.findEventById(root.event_id)).toBeUndefined();
    await act(async () => view.finish(older));
    await waitFor(() =>
      expect(view.client.getQueryData<MatrixEvent>(view.key)?.getContent().body).toBe('A')
    );
    expect(f.room.getKnownEvent(root.event_id)?.getContent().body).toBe('A');
    await act(async () => {
      release.resolve();
      await scan;
    });
    expect(f.room.findEventById(root.event_id)?.getContent().body).toBe('A');
    expect(getRoomStandaloneRoots(f.room)[0]?.getContent().body).toBe('A');
  } finally {
    release.resolve();
    await scan;
    view.unmount();
    view.client.clear();
  }
});

it('scrubs a retracted edit even when the encrypted pin has no key', async () => {
  const f = setup();
  const encrypted = {
    ...cached,
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample', algorithm: 'm.megolm.v1.aes-sha2' },
  };
  await saveRoomEventsToCache(sessionId, roomId, [structuredClone(encrypted)]);
  const models = f.mx.getEventMapper({ decrypt: false });
  const held = f.room.addKnownEvent(models(structuredClone(encrypted)));
  vi.spyOn(f.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.isEncrypted())
      await event.attemptDecryption({
        decryptEvent: async () => {
          throw new Error('key unavailable');
        },
      } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0]);
  });
  const view = mount(f, encrypted);
  try {
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    expect(getAppliedEdit(held)?.getId()).toBe('$B');
    await act(async () => view.finish({ ...encrypted, unsigned: {} }));
    await waitFor(async () => {
      const saved = await loadCachedRoomEvent(sessionId, roomId, root.event_id);
      expect(saved?.type).toBe('m.room.encrypted');
      expect(saved?.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
    });
    expect(held.isDecryptionFailure()).toBe(true);
    expect(f.room.redactedBundledEdits.has('$B')).toBe(true);
    notifyStandaloneRootRecovery(f.room, []);
    await loadRoomStandaloneRoots(f.options);
    held['setClearData']({ clearEvent: { type: 'm.room.message', content: root.content } });
    expect(getAppliedEdit(held)).toBeNull();
    expect(held.getContent().body).toBe(root.content.body);
  } finally {
    view.unmount();
    view.client.clear();
  }
});

it.each(['edit', 'redaction'])(
  'uses a fresh pinned /event %s in the pin and standalone catalog',
  async (change) => {
    const { mx, room, options } = setup();
    const root = text('$pinned', 100);
    await saveRoomEventsToCache(sessionId, roomId, [root], null);
    await loadRoomStandaloneRoots(options);
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...text('$pin-state', 120),
        type: 'm.room.pinned_events',
        state_key: '',
        content: { pinned: [root.event_id] },
      }),
    ]);
    const fresh =
      change === 'redaction'
        ? tombstone(root)
        : {
            ...root,
            unsigned: {
              'm.relations': { 'm.replace': edit(root.event_id, 'Fresh edit from the server') },
            },
          };
    const { promise, resolve: completeFetch } = deferred<IEvent>();
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(promise);
    const client = new QueryClient();
    client.setQueryData([roomId, root.event_id, undefined], new MatrixEvent(structuredClone(root)));
    const { result, unmount } = renderHook(() => usePinnedThreadEvents(room, true), {
      wrapper: ({ children }) => (
        <MatrixClientProvider value={mx}>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </MatrixClientProvider>
      ),
    });
    const rows = () =>
      withStandaloneThreadRoots([], room, result.current, getRoomStandaloneRoots(room), () => true);
    try {
      await waitFor(() => expect(fetch).toHaveBeenCalledWith(roomId, root.event_id));
      expect(rows()[0]?.event.getContent().body).toBe('Sample question');
      await act(async () => completeFetch(fresh));
      const expected = change === 'redaction' ? [] : ['Fresh edit from the server'];
      const bodies = (events: readonly MatrixEvent[]) =>
        events.map((event) => event.getContent().body);
      await waitFor(() => expect(bodies(result.current)).toEqual(expected));
      expect(bodies(getRoomStandaloneRoots(room))).toEqual(expected);
      expect(bodies(rows().map(({ event }) => event))).toEqual(expected);
      if (change === 'edit') expect(rows()[0]?.event).toBe(result.current[0]);

      notifyStandaloneRootRecovery(room);
      await loadRoomStandaloneRoots(options);
      expect(bodies(getRoomStandaloneRoots(room))).toEqual(expected);
    } finally {
      unmount();
      client.clear();
    }
  }
);

it.each(['older edit', 'no edit', 'live edit'] as const)(
  'refreshes an unchanged detached pin authoritatively but preserves a concurrent %s',
  async (change) => {
    const { mx, room } = setup();
    const raw = text('$pin', 100);
    const oldEdit = { ...edit(raw.event_id, 'A'), event_id: '$edit-A' };
    const cachedEdit = { ...edit(raw.event_id, 'B'), event_id: '$edit-B', origin_server_ts: 150 };
    const bundle = (replacement: typeof oldEdit) => ({
      'm.relations': { 'm.replace': replacement },
    });
    const map = mx.getEventMapper({ decrypt: false });
    const cached = map({ ...raw, unsigned: bundle(cachedEdit) });
    const held = room.addKnownEvent(map({ ...raw, unsigned: bundle(cachedEdit) }));
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...text('$pin-state', 120),
        type: 'm.room.pinned_events',
        state_key: '',
        content: { pinned: [raw.event_id] },
      }),
    ]);
    const { promise, resolve: completeFetch } = deferred<IEvent>();
    const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(promise);
    const client = new QueryClient();
    const key = [roomId, raw.event_id, undefined];
    client.setQueryData(key, cached);
    const { result, unmount } = renderHook(() => usePinnedThreadEvents(room, true), {
      wrapper: ({ children }) => (
        <MatrixClientProvider value={mx}>
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        </MatrixClientProvider>
      ),
    });
    try {
      await waitFor(() => expect(fetch).toHaveBeenCalledWith(roomId, raw.event_id));
      expect(result.current[0]?.getContent().body).toBe('B');
      if (change === 'live edit') {
        // The preferred Room instance changes, but the React Query instance is untouched.
        await act(async () => {
          await room.addLiveEvents(
            [map({ ...edit(raw.event_id, 'C'), event_id: '$edit-C', origin_server_ts: 200 })],
            { addToState: false }
          );
        });
        expect(held.replacingEvent()?.getId()).toBe('$edit-C');
      }
      await act(async () =>
        completeFetch(change === 'no edit' ? raw : { ...raw, unsigned: bundle(oldEdit) })
      );
      const expected =
        change === 'older edit' ? 'A' : change === 'no edit' ? 'Sample question' : 'C';
      await waitFor(() => expect(result.current[0]?.getContent().body).toBe(expected));
      expect(result.current[0]).toBe(held);
      if (change === 'live edit') {
        expect(client.getQueryData(key)).toBe(cached);
        expect(held.replacingEvent()?.getId()).toBe('$edit-C');
      } else {
        const appliedId = change === 'older edit' ? '$edit-A' : undefined;
        expect(held.replacingEvent()?.getId()).toBe(appliedId);
        expect(held.getUnsigned()['m.relations']?.['m.replace']?.event_id).toBe(appliedId);
      }
    } finally {
      unmount();
      client.clear();
    }
  }
);

it('does not rediscover a stale cached root after its pinned refresh returned a tombstone', async () => {
  const { mx, room, wrapper, request } = setup();
  const root = text('$old-pin', 10);
  const older = text('$even-older', 5);
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [...messages(MAX_STANDALONE_ROOTS), root, older],
    null
  );
  await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
  const catalog = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(catalog.result.current.hasMore).toBe(true));
  expect(catalog.result.current.standaloneRoots).toHaveLength(MAX_STANDALONE_ROOTS);
  expect(room.getKnownEvent(root.event_id)).toBeUndefined();
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...text('$pin-state', 120),
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned: [root.event_id] },
    }),
  ]);
  vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue({
    ...root,
    content: {},
    unsigned: { redacted_because: redaction(root.event_id) },
  });
  const client = new QueryClient();
  const queryKey = [roomId, root.event_id, undefined];
  client.setQueryData(queryKey, new MatrixEvent(structuredClone(root)));
  const pins = renderHook(() => usePinnedThreadEvents(room, true), {
    wrapper: ({ children }) => (
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </MatrixClientProvider>
    ),
  });
  try {
    await waitFor(() =>
      expect(client.getQueryData<MatrixEvent>(queryKey)?.isRedacted()).toBe(true)
    );
    await act(async () => catalog.result.current.loadMore());
    expect(catalog.result.current.hasMore).toBe(false);
    expect(catalog.result.current.standaloneRoots).toHaveLength(MAX_STANDALONE_ROOTS + 1);
    expect(catalog.result.current.standaloneRoots.at(-1)?.getId()).toBe(older.event_id);
    expect(room.getKnownEvent(root.event_id)?.isRedacted()).toBe(true);
    expect(pins.result.current).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  } finally {
    pins.unmount();
    client.clear();
  }
});
